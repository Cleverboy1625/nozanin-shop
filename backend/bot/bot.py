"""
Mahliyo Telegram bot.
Ishga tushirish: python -m bot.bot
"""
import asyncio
import html
import io
import logging
import os
import re
import sys
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from aiogram import Bot, Dispatcher, F
from aiogram.exceptions import TelegramBadRequest, TelegramForbiddenError, TelegramNetworkError, TelegramUnauthorizedError
from aiogram.filters import CommandStart, Command
from aiogram.types import BotCommand, CallbackQuery, Message
from aiogram.utils.keyboard import InlineKeyboardBuilder
from sqlalchemy.orm import joinedload

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None
    ImageOps = None

from app import models
from app.config import is_configured_admin, is_valid_bot_token, settings
from app.database import Base, SessionLocal, engine
from app.routers.orders import build_courier_cash_summary
from app.routers.settings import get_or_create_store_settings
from app.routers.users import upsert_shop_user
from app.report_service import (
    LOW_STOCK_THRESHOLD,
    build_daily_report,
    build_product_snapshot,
    format_product_post_caption,
    get_admin_telegram_ids,
    money,
    notify_admins,
    parse_chat_targets,
    publish_product_post,
    resolve_product_chat_targets,
    send_daily_report_to_admins,
    send_telegram_message,
)
from bot.keyboards import (
    admin_panel_keyboard,
    categories_keyboard,
    category_products_keyboard,
    language_keyboard,
    product_detail_keyboard,
    shop_keyboard,
)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

bot = None
try:
    if is_valid_bot_token(settings.BOT_TOKEN):
        bot = Bot(token=settings.BOT_TOKEN)
    else:
        logger.warning("BOT_TOKEN sozlanmagan yoki namuna qiymatda; Telegram bot kutish rejimida")
except Exception as e:
    logger.warning("Bot initialization failed: %s", e)
    bot = None

# Dispatcher can be created even if bot is None; it will be used only when bot is available
dp = Dispatcher()
last_start_messages: dict[int, int] = {}
new_product_drafts: dict[int, dict] = {}
MAX_TRACKED_CHATS = 2000

STATUS_BADGES = {
    "yangi": "🆕 Yangi",
    "tayyor": "📦 Tayyorlanmoqda",
    "yolda": "🛵 Yo'lda",
    "yetkazildi": "✅ Yetkazildi",
    "bekor": "❌ Bekor qilindi",
}

BOT_COMMANDS = [
    BotCommand(command="start", description="Do'konni ochish va bosh menyu"),
    BotCommand(command="catalog", description="Mahsulotlar katalogi / Каталог"),
    BotCommand(command="orders", description="Buyurtmalarim / Мои заказы"),
    BotCommand(command="lang", description="Tilni tanlash / Выбрать язык"),
    BotCommand(command="contact", description="Aloqa / Контакты"),
    BotCommand(command="help", description="Yordam / Помощь"),
    BotCommand(command="admin", description="Admin/sotuvchi paneli"),
    BotCommand(command="newproduct", description="Yangi mahsulot qo'shish va kanalga joylash"),
    BotCommand(command="channel", description="Sotuvchi kanali yoki guruhini ulash"),
    BotCommand(command="courier", description="Kuryer buyurtmalari va naqd hisob"),
]


async def setup_bot_commands(target_bot: Bot) -> None:
    try:
        await target_bot.set_my_commands(BOT_COMMANDS)
    except Exception as exc:
        logger.warning("Bot komandalari menyusi o'rnatilmadi: %s", exc)


async def delete_webhook_with_retry() -> None:
    """Telegram API vaqtincha javob bermasa botni to'xtatib qo'ymaslik."""
    while True:
        try:
            await bot.delete_webhook(drop_pending_updates=True)
            return
        except TelegramNetworkError as exc:
            logger.warning(
                "Telegram API bilan aloqa o'rnatilmadi (%s). 5 soniyadan keyin qayta uriniladi.",
                exc,
            )
            await asyncio.sleep(5)


def get_user_role(user_id: int) -> str | None:
    if is_configured_admin(user_id):
        return "admin"
    db = SessionLocal()
    try:
        staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user_id).first()
        return staff.role if staff else None
    finally:
        db.close()


def is_admin(user_id: int) -> bool:
    return get_user_role(user_id) is not None


def _maps(latitude, longitude) -> str:
    return f"https://maps.google.com/?q={latitude},{longitude}" if latitude and longitude else "Lokatsiya kiritilmagan"


def _store_info():
    db = SessionLocal()
    try:
        s = get_or_create_store_settings(db)
        return {
            "store_name": s.store_name,
            "tagline": s.tagline,
            "phone": s.phone,
            "telegram_username": s.telegram_username,
            "address": s.address,
            "work_hours": s.work_hours,
        }
    finally:
        db.close()


def _track_bot_user(from_user) -> None:
    if not from_user or not getattr(from_user, "id", None):
        return
    db = SessionLocal()
    try:
        upsert_shop_user(
            db,
            telegram_user_id=from_user.id,
            first_name=getattr(from_user, "first_name", None),
            last_name=getattr(from_user, "last_name", None),
            username=getattr(from_user, "username", None),
        )
        db.commit()
    except Exception:
        db.rollback()
    finally:
        db.close()


def get_user_lang(user_id: int) -> str:
    if not user_id:
        return "uz"
    db = SessionLocal()
    try:
        row = db.query(models.ShopUser).filter(models.ShopUser.telegram_user_id == user_id).first()
        return row.language if row and row.language in {"uz", "ru"} else "uz"
    finally:
        db.close()


def _welcome_text(user_name: str | None = None, lang: str = "uz") -> str:
    info = _store_info()
    store = html.escape(info["store_name"])
    tagline = html.escape(info["tagline"] or "")
    if lang == "ru":
        greeting = f"Здравствуйте, <b>{html.escape(user_name)}</b>!\n\n" if user_name else ""
        return (
            f"{greeting}"
            f"🛍 <b>{store}</b> — добро пожаловать в наш интернет-магазин!\n\n"
            "Откройте магазин кнопкой ниже или посмотрите каталог и свои заказы прямо в боте."
        )
    greeting = f"Assalomu alaykum, <b>{html.escape(user_name)}</b>!\n\n" if user_name else ""
    return (
        f"{greeting}"
        f"🛍 <b>{store}</b> — {tagline or 'onlayn do‘konimizga xush kelibsiz!'}\n\n"
        "Quyidagi tugma orqali do'konni oching yoki katalog va buyurtmalaringizni to'g'ridan-to'g'ri botda ko'ring."
    )


def _contact_text(lang: str = "uz") -> str:
    info = _store_info()
    if lang == "ru":
        return (
            f"📞 <b>Контакты {html.escape(info['store_name'])}</b>\n\n"
            f"• Telegram: {html.escape(info['telegram_username'])}\n"
            f"• Телефон: {html.escape(info['phone'])}\n"
            f"• Адрес: {html.escape(info['address'])}\n"
            f"• Режим работы: {html.escape(info['work_hours'])}"
        )
    return (
        f"📞 <b>{html.escape(info['store_name'])} bilan aloqa</b>\n\n"
        f"• Telegram: {html.escape(info['telegram_username'])}\n"
        f"• Telefon: {html.escape(info['phone'])}\n"
        f"• Manzil: {html.escape(info['address'])}\n"
        f"• Ish vaqti: {html.escape(info['work_hours'])}"
    )


def _help_text(lang: str = "uz") -> str:
    if lang == "ru":
        return (
            "❓ <b>Помощь и частые вопросы</b>\n\n"
            "1. <b>Как оформить заказ?</b>\n"
            "Нажмите «🛍 Открыть магазин», выберите товар, размер/цвет и подтвердите заказ в корзине.\n\n"
            "2. <b>Оплата и доставка:</b>\n"
            "Оплата наличными при получении. Доставка по Ташкенту 1–3 дня.\n\n"
            "3. <b>Команды:</b>\n"
            "/start — Главное меню\n"
            "/catalog — Каталог товаров\n"
            "/orders — Мои заказы\n"
            "/lang — Выбрать язык\n"
            "/contact — Контакты"
        )
    return (
        "❓ <b>Yordam va tez-tez so'raladigan savollar</b>\n\n"
        "1. <b>Qanday buyurtma beraman?</b>\n"
        "«🛍 Do'konni ochish» tugmasini bosing, mahsulot, o'lcham/rang tanlang va savat orqali tasdiqlang.\n\n"
        "2. <b>Yetkazib berish va to'lov:</b>\n"
        "To'lov yetkazib berishda naqd pulda. Toshkent bo'ylab 1–3 ish kuni.\n\n"
        "3. <b>Buyurtmani bekor qilish:</b>\n"
        "Buyurtma berilgandan so'ng 6 soat ichida /orders orqali bekor qilishingiz mumkin.\n\n"
        "4. <b>Foydali buyruqlar:</b>\n"
        "/start — Bosh menyu\n"
        "/catalog — Mahsulotlar katalogi\n"
        "/orders — Mening buyurtmalarim\n"
        "/lang — Tilni almashtirish\n"
        "/contact — Aloqa ma'lumotlari"
    )


def _build_admin_summary_text(db) -> str:
    today = datetime.now(ZoneInfo(settings.TIMEZONE)).date()
    report = build_daily_report(db, today)
    active_orders = db.query(models.Order).filter(
        models.Order.status.in_(["yangi", "tayyor", "yolda"])
    ).count()
    low_stock_count = db.query(models.Variant).filter(
        models.Variant.stock_qty <= LOW_STOCK_THRESHOLD
    ).count()
    products_count = db.query(models.Product).count()
    users_count = db.query(models.ShopUser).count()
    return (
        f"📊 <b>Boshqaruv paneli — {html.escape(report['date'])}</b>\n\n"
        f"• Bugungi buyurtmalar: <b>{report['orders_count']} ta</b>\n"
        f"• Bugungi tushum: <b>{money(report['revenue'])}</b>\n"
        f"• Sotilgan mahsulotlar: <b>{report['items_sold']} dona</b>\n"
        f"• Faol buyurtmalar: <b>{active_orders} ta</b>\n"
        f"• Jami mahsulotlar: <b>{products_count} ta</b>\n"
        f"• Ro'yxatdagi mijozlar: <b>{users_count} ta</b>\n"
        f"• Kam qolgan variantlar (≤{LOW_STOCK_THRESHOLD}): <b>{low_stock_count} ta</b>"
    )


async def _send_catalog(target: Message, edit: bool = False):
    db = SessionLocal()
    try:
        categories = (
            db.query(models.Category)
            .filter(models.Category.active == 1)
            .order_by(models.Category.created_at.asc())
            .all()
        )
        text = "📦 <b>Katalog</b>\n\nQaysi bo'limdagi mahsulotlarni ko'rmoqchisiz?"
        markup = categories_keyboard(categories, settings.WEBAPP_URL)
        if edit:
            await target.edit_text(text, reply_markup=markup, parse_mode="HTML")
        else:
            await target.answer(text, reply_markup=markup, parse_mode="HTML")
    finally:
        db.close()


async def _send_user_orders(target: Message, user_id: int):
    db = SessionLocal()
    try:
        orders = (
            db.query(models.Order)
            .options(joinedload(models.Order.items))
            .filter(models.Order.telegram_user_id == user_id)
            .order_by(models.Order.created_at.desc())
            .limit(5)
            .all()
        )
        if not orders:
            await target.answer(
                "📭 Sizda hozircha buyurtmalar yo'q.\nDo'kondan mahsulot tanlab ilk buyurtmangizni bering!",
                reply_markup=shop_keyboard(settings.WEBAPP_URL, get_user_role(user_id)),
            )
            return

        for order in orders:
            badge = STATUS_BADGES.get(order.status, order.status)
            items_lines = "\n".join(
                f"  • {html.escape(it.product_name)} ({html.escape(it.variant_label)}) × {it.qty}"
                for it in order.items
            )
            text = (
                f"🧾 <b>Buyurtma № {order.id[:8]}</b>\n"
                f"Holat: {badge}\n"
                f"Yetkazish sanasi: {order.delivery_date}\n"
                f"{items_lines}\n"
                f"<b>Jami: {money(order.total)}</b>"
            )
            can_cancel = (
                order.status not in {"bekor", "yetkazildi"}
                and datetime.utcnow() - order.created_at <= timedelta(hours=6)
            )
            markup = None
            if can_cancel:
                kb = InlineKeyboardBuilder()
                kb.button(text="❌ Buyurtmani bekor qilish", callback_data=f"cancel_order:{order.id}")
                markup = kb.as_markup()
            await target.answer(text, reply_markup=markup, parse_mode="HTML")
    finally:
        db.close()


async def _send_courier_orders(target: Message, user_id: int):
    db = SessionLocal()
    try:
        courier = db.query(models.Admin).filter(
            models.Admin.telegram_user_id == user_id,
            models.Admin.role == "courier",
        ).first()
        if not courier:
            await target.answer("Bu buyruq faqat kuryerlar uchun.")
            return
        orders = (
            db.query(models.Order)
            .options(joinedload(models.Order.seller))
            .filter(
                models.Order.courier_id == courier.id,
                models.Order.status.in_(["yangi", "tayyor", "yolda"]),
            )
            .all()
        )
        summary = build_courier_cash_summary(db, courier)
        cash_header = (
            f"💵 <b>Bugungi kuryer hisobi ({summary['date']}):</b>\n"
            f"• Yetkazildi: <b>{summary['delivered_today_count']} ta</b> — <b>{money(summary['cash_collected_today'])}</b>\n"
            f"• Faol buyurtmalar: <b>{summary['active_assigned_count']} ta</b> (kutilayotgan naqd: {money(summary['cash_expected_active'])})\n"
        )
        if not orders:
            await target.answer(cash_header + "\nSizga biriktirilgan faol buyurtma yo'q.", parse_mode="HTML")
            return
        groups: dict = {}
        for order in orders:
            groups.setdefault(order.seller_id, []).append(order)
        for idx, (_, group) in enumerate(groups.items()):
            seller = group[0].seller
            title = html.escape(seller.full_name) if seller and seller.full_name else "Sotuvchi"
            phone = html.escape(seller.phone) if seller and seller.phone else "-"
            prefix = f"{cash_header}\n" if idx == 0 else ""
            await target.answer(
                f"{prefix}📦 <b>{title}</b> — {len(group)} ta buyurtma\n"
                f"📞 {phone}\n"
                f"📍 {_maps(seller.latitude if seller else None, seller.longitude if seller else None)}",
                parse_mode="HTML",
            )
            for order in group:
                keyboard = InlineKeyboardBuilder()
                if order.status != "yolda":
                    keyboard.button(text="📦 Mahsulotlarni oldim", callback_data=f"pickup:{order.id}")
                await target.answer(
                    f"№ {order.id[:8]}\n"
                    f"{html.escape(order.customer_name)} · {html.escape(order.customer_phone)}\n"
                    f"📍 {_maps(order.delivery_latitude, order.delivery_longitude)}",
                    reply_markup=keyboard.as_markup() if order.status != "yolda" else None,
                    parse_mode="HTML",
                )
    finally:
        db.close()


@dp.message(CommandStart())
async def cmd_start(message: Message):
    _track_bot_user(message.from_user)
    user_id = message.from_user.id if message.from_user else 0
    new_product_drafts.pop(user_id, None)

    # Deep-link: /start prod_<product_id> (kanal/guruh postidagi tugmadan kelganda)
    raw_text = (message.text or "").strip()
    parts = raw_text.split(maxsplit=1)
    if len(parts) == 2 and parts[1].startswith("prod_"):
        product_id = parts[1][5:].strip()
        db = SessionLocal()
        try:
            product = (
                db.query(models.Product)
                .options(joinedload(models.Product.variants))
                .filter(models.Product.id == product_id)
                .first()
            )
            if product:
                snapshot = build_product_snapshot(product, db=db)
                caption = format_product_post_caption(snapshot)
                markup = product_detail_keyboard(product.category, settings.WEBAPP_URL)
                await message.answer(caption, reply_markup=markup, parse_mode="HTML")
                return
        finally:
            db.close()

    previous_message_id = last_start_messages.get(message.chat.id)
    if previous_message_id and message.bot:
        try:
            await message.bot.delete_message(message.chat.id, previous_message_id)
        except Exception:
            pass
    user_name = message.from_user.first_name if message.from_user else None
    role = get_user_role(user_id)
    lang = get_user_lang(user_id)
    text = _welcome_text(user_name, lang=lang)
    for attempt in range(2):
        try:
            sent_message = await message.answer(
                text,
                reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
                parse_mode="HTML",
            )
            if len(last_start_messages) >= MAX_TRACKED_CHATS:
                last_start_messages.clear()
            last_start_messages[message.chat.id] = sent_message.message_id
            return
        except TelegramNetworkError as exc:
            if attempt == 0:
                logger.warning("/start javobi yuborilmadi (%s); qayta urinilmoqda.", exc)
                await asyncio.sleep(2)
            else:
                logger.warning("/start javobi yuborilmadi: Telegram tarmog'i vaqtincha mavjud emas (%s).", exc)


@dp.message(Command("catalog"))
async def cmd_catalog(message: Message):
    await _send_catalog(message)


@dp.message(Command("orders"))
async def cmd_orders(message: Message):
    if not message.from_user:
        return
    await _send_user_orders(message, message.from_user.id)


@dp.message(Command("lang"))
async def cmd_lang(message: Message):
    await message.answer(
        "🌐 Tilni tanlang / Выберите язык:",
        reply_markup=language_keyboard(),
    )


@dp.message(Command("contact"))
async def cmd_contact(message: Message):
    uid = message.from_user.id if message.from_user else 0
    role = get_user_role(uid)
    lang = get_user_lang(uid)
    await message.answer(
        _contact_text(lang=lang),
        reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
        parse_mode="HTML",
    )


@dp.message(Command("help"))
async def cmd_help(message: Message):
    uid = message.from_user.id if message.from_user else 0
    role = get_user_role(uid)
    lang = get_user_lang(uid)
    await message.answer(
        _help_text(lang=lang),
        reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
        parse_mode="HTML",
    )


@dp.message(Command("admin"))
async def cmd_admin(message: Message):
    if not message.from_user:
        return
    role = get_user_role(message.from_user.id)
    if role not in {"admin", "seller"}:
        await message.answer("Bu buyruq faqat administrator va sotuvchilar uchun.")
        return
    db = SessionLocal()
    try:
        text = _build_admin_summary_text(db)
        await message.answer(
            text,
            reply_markup=admin_panel_keyboard(settings.WEBAPP_URL),
            parse_mode="HTML",
        )
    finally:
        db.close()


def _channel_help_text(db, user_id: int) -> str:
    staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user_id).first()
    store_row = get_or_create_store_settings(db)
    personal = staff.channel_id if staff and staff.channel_id else "Ulanmagan"
    store_ch = store_row.channel_id if getattr(store_row, "channel_id", "") else "Ulanmagan"
    all_targets = resolve_product_chat_targets(
        db,
        seller_id=staff.id if staff else None,
        actor_telegram_id=user_id,
    )
    active_line = ", ".join(html.escape(t) for t in all_targets) if all_targets else "Yo'q"
    return (
        "📢 <b>Kanal / guruhga avtomatik post sozlamasi</b>\n\n"
        f"• Shaxsiy kanalingiz: <code>{html.escape(personal)}</code>\n"
        f"• Do'kon umumiy kanali: <code>{html.escape(store_ch)}</code>\n"
        f"• Hozir yuboriladigan manzillar: <b>{active_line}</b>\n\n"
        "<b>Qanday ulash kerak?</b>\n"
        "1. Botni kanalingiz yoki guruhingizga <b>Admin</b> qilib qo'shing (xabar joylash huquqi bilan).\n"
        "2. Kanal username yoki ID sini yuboring:\n"
        "<code>/channel @kanalingiz</code>\n"
        "yoki maxfiy guruh/kanal uchun:\n"
        "<code>/channel -1001234567890</code>\n"
        "<i>(Bir nechta kanal uchun vergul bilan: <code>/channel @kanal1, @kanal2</code>)</i>\n\n"
        "O'chirish uchun: <code>/channel off</code>"
    )


@dp.message(Command("channel"))
async def cmd_channel(message: Message):
    if not message.from_user:
        return
    user_id = message.from_user.id
    role = get_user_role(user_id)
    if role not in {"admin", "seller"}:
        await message.answer("Bu buyruq faqat administrator va sotuvchilar uchun.")
        return

    parts = (message.text or "").strip().split(maxsplit=1)
    db = SessionLocal()
    try:
        if len(parts) < 2 or not parts[1].strip():
            await message.answer(_channel_help_text(db, user_id), parse_mode="HTML")
            return

        arg = parts[1].strip()
        staff = db.query(models.Admin).filter(models.Admin.telegram_user_id == user_id).first()
        if not staff:
            staff = models.Admin(
                telegram_user_id=user_id,
                full_name=message.from_user.first_name,
                role="admin" if is_configured_admin(user_id) else "seller",
                orders_enabled=1,
            )
            db.add(staff)
            db.flush()

        if arg.lower() in {"off", "clear", "none", "ochir", "o'chir"}:
            staff.channel_id = None
            db.commit()
            await message.answer("✅ Shaxsiy kanal/guruh uzildi.", parse_mode="HTML")
            return

        targets = parse_chat_targets(arg)
        if not targets:
            await message.answer("⚠️ Noto'g'ri format. Masalan: <code>/channel @kanalingiz</code>", parse_mode="HTML")
            return

        staff.channel_id = ", ".join(targets)
        db.commit()

        checks = []
        if message.bot:
            for target in targets:
                try:
                    chat = await message.bot.get_chat(target)
                    title = html.escape(getattr(chat, "title", None) or target)
                    checks.append(f"✅ {title} (<code>{html.escape(target)}</code>)")
                except Exception:
                    checks.append(
                        f"⚠️ <code>{html.escape(target)}</code> — bot hali kanal/guruhga admin qilinmagan ko'rinadi"
                    )
        check_block = ("\n" + "\n".join(checks)) if checks else ""
        await message.answer(
            f"✅ <b>Kanal/guruh saqlandi:</b> <code>{html.escape(staff.channel_id)}</code>{check_block}\n\n"
            "Endi yangi mahsulot qo'shganingizda rasm va ma'lumotlar chiroyli post bo'lib avtomatik joylanadi! 🚀",
            parse_mode="HTML",
        )
    finally:
        db.close()


def _new_product_cancel_kb(skip_callback: str | None = None):
    kb = InlineKeyboardBuilder()
    if skip_callback:
        kb.button(text="⏭ O'tkazib yuborish", callback_data=skip_callback)
    kb.button(text="❌ Bekor qilish", callback_data="newprod:cancel")
    kb.adjust(1)
    return kb.as_markup()


async def _start_new_product_wizard(target: Message, user_id: int):
    role = get_user_role(user_id)
    if role not in {"admin", "seller"}:
        await target.answer("Bu buyruq faqat administrator va sotuvchilar uchun.")
        return
    new_product_drafts[user_id] = {
        "step": "photo",
        "image_url": None,
        "name": "",
        "category": "kiyim",
        "emoji": "🛍",
        "price": 0,
        "old_price": None,
        "variants": [],
        "description": "",
    }
    await target.answer(
        "➕ <b>Yangi mahsulot qo'shish (1/5)</b>\n\n"
        "📸 Mahsulot <b>rasmini</b> yuboring.\n"
        "<i>(Rasmsiz davom etish uchun pastdagi tugmani bosing.)</i>",
        reply_markup=_new_product_cancel_kb("newprod:skip_photo"),
        parse_mode="HTML",
    )


@dp.message(Command("newproduct", "addproduct"))
async def cmd_newproduct(message: Message):
    if not message.from_user:
        return
    await _start_new_product_wizard(message, message.from_user.id)


@dp.message(Command("cancel"))
async def cmd_cancel(message: Message):
    if not message.from_user:
        return
    if new_product_drafts.pop(message.from_user.id, None) is not None:
        await message.answer("❌ Mahsulot qo'shish bekor qilindi.")
    else:
        await message.answer("Bekor qilinadigan faol jarayon yo'q.")


@dp.message(Command("courier"))
async def show_courier_orders(message: Message):
    if not message.from_user:
        return
    await _send_courier_orders(message, message.from_user.id)


@dp.callback_query(F.data.startswith("lang:"))
async def handle_language_callback(call: CallbackQuery):
    lang = call.data.split(":", 1)[1]
    if lang not in {"uz", "ru"}:
        lang = "uz"
    db = SessionLocal()
    try:
        upsert_shop_user(
            db,
            telegram_user_id=call.from_user.id,
            first_name=call.from_user.first_name,
            last_name=call.from_user.last_name,
            username=call.from_user.username,
            language=lang,
        )
        db.commit()
    finally:
        db.close()
    role = get_user_role(call.from_user.id)
    await call.message.edit_text(
        _welcome_text(call.from_user.first_name, lang=lang),
        reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
        parse_mode="HTML",
    )
    await call.answer("Til o'zgartirildi ✓" if lang == "uz" else "Язык изменён ✓")


@dp.callback_query(F.data.startswith("menu:"))
async def handle_menu_callback(call: CallbackQuery):
    action = call.data.split(":", 1)[1]
    user_id = call.from_user.id
    role = get_user_role(user_id)
    lang = get_user_lang(user_id)
    if action == "lang":
        await call.message.edit_text(
            "🌐 Tilni tanlang / Выберите язык:",
            reply_markup=language_keyboard(),
        )
        await call.answer()
        return
    if action == "home":
        await call.message.edit_text(
            _welcome_text(call.from_user.first_name, lang=lang),
            reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
            parse_mode="HTML",
        )
        await call.answer()
    elif action == "catalog":
        await _send_catalog(call.message, edit=True)
        await call.answer()
    elif action == "orders":
        await call.answer()
        await _send_user_orders(call.message, user_id)
    elif action == "contact":
        await call.message.edit_text(
            _contact_text(lang=lang),
            reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
            parse_mode="HTML",
        )
        await call.answer()
    elif action == "help":
        await call.message.edit_text(
            _help_text(lang=lang),
            reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role, lang=lang),
            parse_mode="HTML",
        )
        await call.answer()
    elif action == "courier":
        await call.answer()
        await _send_courier_orders(call.message, user_id)
    elif action == "admin":
        if role not in {"admin", "seller"}:
            await call.answer("Bu bo'lim faqat admin/sotuvchilar uchun", show_alert=True)
            return
        db = SessionLocal()
        try:
            text = _build_admin_summary_text(db)
            try:
                await call.message.edit_text(
                    text,
                    reply_markup=admin_panel_keyboard(settings.WEBAPP_URL),
                    parse_mode="HTML",
                )
            except TelegramBadRequest:
                pass
            await call.answer("Yangilandi")
        finally:
            db.close()


@dp.callback_query(F.data.startswith("cat:"))
async def handle_category_callback(call: CallbackQuery):
    slug = call.data.split(":", 1)[1]
    db = SessionLocal()
    try:
        category = db.query(models.Category).filter(models.Category.slug == slug).first()
        products = (
            db.query(models.Product)
            .options(joinedload(models.Product.variants))
            .filter(models.Product.category == slug)
            .order_by(models.Product.created_at.desc())
            .limit(10)
            .all()
        )
        cat_name = html.escape(category.name) if category else html.escape(slug)
        if not products:
            await call.message.edit_text(
                f"📂 <b>{cat_name}</b>\n\nHozircha bu bo'limda mahsulot yo'q.",
                reply_markup=categories_keyboard(
                    db.query(models.Category).filter(models.Category.active == 1).all(),
                    settings.WEBAPP_URL,
                ),
                parse_mode="HTML",
            )
            await call.answer()
            return
        await call.message.edit_text(
            f"📂 <b>{cat_name}</b> ({len(products)} ta mahsulot)\n\nBatafsil ko'rish uchun mahsulotni tanlang:",
            reply_markup=category_products_keyboard(products, settings.WEBAPP_URL),
            parse_mode="HTML",
        )
        await call.answer()
    finally:
        db.close()


@dp.callback_query(F.data.startswith("prod:"))
async def handle_product_callback(call: CallbackQuery):
    product_id = call.data.split(":", 1)[1]
    db = SessionLocal()
    try:
        product = (
            db.query(models.Product)
            .options(joinedload(models.Product.variants))
            .filter(models.Product.id == product_id)
            .first()
        )
        if not product:
            await call.answer("Mahsulot topilmadi", show_alert=True)
            return
        prices = [v.price for v in product.variants]
        price_str = (
            money(min(prices)) if prices and min(prices) == max(prices)
            else f"{money(min(prices))} – {money(max(prices))}" if prices else "Kelishiladi"
        )
        total_stock = sum(v.stock_qty for v in product.variants)
        sizes = ", ".join(sorted({v.label for v in product.variants if v.stock_qty > 0})) or "Tugagan"
        desc = html.escape(product.description or "Tavsif kiritilmagan.")
        text = (
            f"{product.emoji or '🛍'} <b>{html.escape(product.name)}</b>\n\n"
            f"{desc}\n\n"
            f"💰 Narx: <b>{price_str}</b>\n"
            f"📏 Mavjud o'lchamlar: {html.escape(sizes)}\n"
            f"📦 Omborda: <b>{total_stock} dona</b>"
        )
        await call.message.edit_text(
            text,
            reply_markup=product_detail_keyboard(product.category, settings.WEBAPP_URL),
            parse_mode="HTML",
        )
        await call.answer()
    finally:
        db.close()


@dp.callback_query(F.data.startswith("admin:"))
async def handle_admin_callback(call: CallbackQuery):
    role = get_user_role(call.from_user.id)
    if role not in {"admin", "seller"}:
        await call.answer("Ruxsat yo'q", show_alert=True)
        return
    action = call.data.split(":", 1)[1]
    db = SessionLocal()
    try:
        if action == "low_stock":
            variants = (
                db.query(models.Variant)
                .options(joinedload(models.Variant.product))
                .filter(models.Variant.stock_qty <= LOW_STOCK_THRESHOLD)
                .order_by(models.Variant.stock_qty.asc())
                .limit(20)
                .all()
            )
            if not variants:
                text = "✅ Barcha mahsulotlar zaxirasi yetarli darajada!"
            else:
                lines = [f"⚠️ <b>Kam qolgan mahsulotlar (≤{LOW_STOCK_THRESHOLD} dona):</b>\n"]
                for v in variants:
                    pname = html.escape(v.product.name) if v.product else "Mahsulot"
                    lines.append(f"• {pname} ({html.escape(v.label)}) — <b>{v.stock_qty} dona</b>")
                text = "\n".join(lines)
            try:
                await call.message.edit_text(
                    text,
                    reply_markup=admin_panel_keyboard(settings.WEBAPP_URL),
                    parse_mode="HTML",
                )
            except TelegramBadRequest:
                pass
            await call.answer()
        elif action == "send_report":
            if role != "admin":
                await call.answer("Hisobot yuborish faqat administrator uchun", show_alert=True)
                return
            send_daily_report_to_admins(db)
            await call.answer("Kunlik hisobot barcha adminlarga yuborildi ✓", show_alert=True)
        elif action == "new_product":
            await call.answer()
            await _start_new_product_wizard(call.message, call.from_user.id)
        elif action == "channel":
            await call.message.answer(_channel_help_text(db, call.from_user.id), parse_mode="HTML")
            await call.answer()
    finally:
        db.close()


@dp.callback_query(F.data.startswith("cancel_order:"))
async def customer_cancel_order(call: CallbackQuery):
    order_id = call.data.split(":", 1)[1]
    db = SessionLocal()
    try:
        order = (
            db.query(models.Order)
            .options(
                joinedload(models.Order.items),
                joinedload(models.Order.promotion),
                joinedload(models.Order.seller),
                joinedload(models.Order.courier),
            )
            .filter(models.Order.id == order_id)
            .first()
        )
        if not order or order.telegram_user_id != call.from_user.id:
            await call.answer("Bu buyurtma sizga tegishli emas", show_alert=True)
            return
        if order.status in {"bekor", "yetkazildi"}:
            await call.answer("Bu buyurtmani bekor qilib bo'lmaydi", show_alert=True)
            return
        if datetime.utcnow() - order.created_at > timedelta(hours=6):
            await call.answer("Buyurtmani faqat 6 soat ichida bekor qilish mumkin", show_alert=True)
            return

        for item in order.items:
            if item.variant_id:
                variant = db.get(models.Variant, item.variant_id)
                if variant:
                    variant.stock_qty += item.qty
        if order.promotion:
            promo = db.query(models.PromoCode).filter(models.PromoCode.code == order.promotion.code).first()
            if promo and promo.used_count > 0:
                promo.used_count -= 1
        if order.seller_id:
            seller = db.get(models.Admin, order.seller_id)
            if seller and seller.daily_order_limit:
                seller.remaining_order_slots = min(seller.daily_order_limit, seller.remaining_order_slots + 1)
        if order.courier_id:
            courier = db.get(models.Admin, order.courier_id)
            if courier and courier.daily_order_limit:
                courier.remaining_order_slots = min(courier.daily_order_limit, courier.remaining_order_slots + 1)

        order.status = "bekor"
        db.add(models.OrderStatusEvent(order_id=order.id, status="bekor", note="Xaridor bot orqali bekor qildi"))
        db.commit()

        cancel_notice = f"❌ Buyurtma xaridor tomonidan bekor qilindi: № {order.id[:8]}"
        admin_ids = get_admin_telegram_ids(db)
        notified = set()
        for aid in admin_ids:
            send_telegram_message(aid, cancel_notice)
            notified.add(aid)
        for person in (order.seller, order.courier):
            if person and person.telegram_user_id not in notified:
                send_telegram_message(person.telegram_user_id, cancel_notice)
                notified.add(person.telegram_user_id)

        await call.message.edit_text(f"❌ Buyurtma № {order.id[:8]} bekor qilindi.")
        await call.answer("Buyurtma bekor qilindi")
    finally:
        db.close()


@dp.callback_query(lambda call: call.data and call.data.startswith("pickup:"))
async def courier_pickup(call: CallbackQuery):
    db = SessionLocal()
    try:
        order = db.get(models.Order, call.data.split(":", 1)[1])
        courier = db.query(models.Admin).filter(
            models.Admin.telegram_user_id == call.from_user.id,
            models.Admin.role == "courier",
        ).first()
        if not order or not courier or order.courier_id != courier.id:
            await call.answer("Bu buyurtma sizga tegishli emas", show_alert=True)
            return
        if order.status not in {"yangi", "tayyor"}:
            await call.answer("Bu buyurtma allaqachon olingan yoki yakunlangan", show_alert=True)
            return
        order.status = "yolda"
        order.courier_collected_at = datetime.utcnow()
        db.add(models.OrderStatusEvent(order_id=order.id, status="yolda", note="Kuryer mahsulotlarni oldi"))
        db.commit()

        keyboard = InlineKeyboardBuilder()
        keyboard.button(text="✅ Buyurtmani qabul qildim", callback_data=f"received:{order.id}")
        try:
            await call.bot.send_message(
                order.telegram_user_id,
                f"🛵 Buyurtmangiz yetkazilmoqda. № {order.id[:8]}",
                reply_markup=keyboard.as_markup(),
            )
        except (TelegramForbiddenError, TelegramBadRequest, TelegramNetworkError) as exc:
            logger.warning("Xaridorga yetkazish xabari yuborilmadi (order=%s): %s", order.id[:8], exc)
        try:
            await call.message.edit_reply_markup(reply_markup=None)
        except TelegramBadRequest:
            pass
        await call.answer("Xaridorga xabar yuborildi")
    finally:
        db.close()


@dp.callback_query(lambda call: call.data and call.data.startswith("received:"))
async def customer_received(call: CallbackQuery):
    db = SessionLocal()
    try:
        order = (
            db.query(models.Order)
            .options(joinedload(models.Order.seller), joinedload(models.Order.courier))
            .filter(models.Order.id == call.data.split(":", 1)[1])
            .first()
        )
        if not order or order.telegram_user_id != call.from_user.id or order.status != "yolda":
            await call.answer("Bu buyurtmani tasdiqlab bo'lmaydi", show_alert=True)
            return
        order.status = "yetkazildi"
        order.customer_confirmed_at = datetime.utcnow()
        db.add(models.OrderStatusEvent(order_id=order.id, status="yetkazildi", note="Xaridor qabul qildi"))
        db.commit()

        text = f"✅ Buyurtma yetkazildi: № {order.id[:8]}"
        admin_ids = get_admin_telegram_ids(db)
        notified = set()
        for aid in admin_ids:
            send_telegram_message(aid, text)
            notified.add(aid)
        for person in (order.seller, order.courier):
            if person and person.telegram_user_id not in notified:
                send_telegram_message(person.telegram_user_id, text)
                notified.add(person.telegram_user_id)
        try:
            await call.message.edit_text(text)
        except TelegramBadRequest:
            pass
        await call.answer("Rahmat! Buyurtmangiz muvaffaqiyatli yakunlandi.")
    finally:
        db.close()


def _resolve_frontend_images_dir() -> Path:
    for depth in (1, 2):
        try:
            candidate = Path(__file__).resolve().parents[depth] / "frontend"
            if candidate.is_dir():
                out = candidate / "product-images"
                out.mkdir(parents=True, exist_ok=True)
                return out
        except IndexError:
            continue
    fallback = Path(__file__).resolve().parents[1] / "frontend" / "product-images"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


async def _save_bot_photo_to_frontend(message: Message) -> str | None:
    if not message.photo or not message.bot:
        return None
    photo = message.photo[-1]
    buf = io.BytesIO()
    await message.bot.download(photo, destination=buf)
    content = buf.getvalue()
    if not content:
        return None
    img_dir = _resolve_frontend_images_dir()
    if Image is not None:
        try:
            with Image.open(io.BytesIO(content)) as img:
                img = ImageOps.exif_transpose(img)
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGBA" if "transparency" in img.info else "RGB")
                img.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
                out_buf = io.BytesIO()
                img.save(out_buf, format="WEBP", quality=82, method=6)
                filename = f"{uuid.uuid4().hex}.webp"
                (img_dir / filename).write_bytes(out_buf.getvalue())
                return f"/product-images/{filename}"
        except Exception:
            pass
    filename = f"{uuid.uuid4().hex}.jpg"
    (img_dir / filename).write_bytes(content)
    return f"/product-images/{filename}"


def _parse_new_product_details(raw_text: str, price: int, old_price: int | None):
    """Parse flexible seller input like 'S, M, L | Oq, Qora | 10\\nTavsif' or plain description."""
    text = (raw_text or "").strip()
    if not text:
        return ([{"label": "Standart", "color": None, "price": price, "old_price": old_price, "stock_qty": 10}], "")

    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    first_line = lines[0]
    rest_desc = "\n".join(lines[1:]).strip()

    if "|" in first_line:
        parts = [p.strip() for p in first_line.split("|")]
        sizes = [s.strip() for s in parts[0].split(",") if s.strip()] or ["Standart"]
        colors = [c.strip() for c in parts[1].split(",") if c.strip()] if len(parts) > 1 and parts[1] else [None]
        stock_qty = 10
        if len(parts) > 2 and parts[2]:
            digits = re.sub(r"[^\d]", "", parts[2])
            if digits:
                stock_qty = max(0, int(digits))
        variants = []
        for size in sizes[:8]:
            for color in colors[:4]:
                variants.append({
                    "label": size[:50],
                    "color": color[:50] if color else None,
                    "price": price,
                    "old_price": old_price,
                    "stock_qty": stock_qty,
                })
        return (variants, rest_desc)

    return ([{"label": "Standart", "color": None, "price": price, "old_price": old_price, "stock_qty": 10}], text)


async def _ask_category_step(target: Message):
    db = SessionLocal()
    try:
        cats = db.query(models.Category).filter(models.Category.active == 1).order_by(models.Category.created_at.asc()).all()
        kb = InlineKeyboardBuilder()
        for c in cats:
            kb.button(text=f"{c.icon or '✨'} {c.name}", callback_data=f"newprod:cat:{c.slug}")
        kb.button(text="❌ Bekor qilish", callback_data="newprod:cancel")
        kb.adjust(2)
        await target.answer(
            "📂 <b>Yangi mahsulot (3/5)</b>\n\nKategoriyani tanlang:",
            reply_markup=kb.as_markup(),
            parse_mode="HTML",
        )
    finally:
        db.close()


async def _finalize_new_product(target: Message, user_id: int, draft: dict):
    db = SessionLocal()
    try:
        actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == user_id).first()
        seller_id = actor.id if actor and actor.role == "seller" else None
        cat = db.query(models.Category).filter(models.Category.slug == draft["category"]).first()
        emoji = (cat.icon if cat and cat.icon else None) or draft.get("emoji") or "🛍"

        product = models.Product(
            name=draft["name"],
            category=draft["category"],
            emoji=emoji,
            description=draft.get("description") or "",
            image_url=draft.get("image_url"),
            seller_id=seller_id,
        )
        db.add(product)
        db.flush()
        variants_data = draft.get("variants") or [
            {"label": "Standart", "color": None, "price": draft["price"], "old_price": draft.get("old_price"), "stock_qty": 10}
        ]
        for v in variants_data:
            db.add(models.Variant(
                product_id=product.id,
                label=v["label"],
                color=v.get("color"),
                price=int(v["price"]),
                old_price=int(v["old_price"]) if v.get("old_price") and int(v["old_price"]) > int(v["price"]) else None,
                stock_qty=int(v.get("stock_qty", 10)),
            ))
        db.commit()
        db.refresh(product)

        snapshot = build_product_snapshot(product, db=db, actor_telegram_id=user_id)
        pub = publish_product_post(snapshot)

        kb = InlineKeyboardBuilder()
        kb.button(text="🔥 Sotuvchan", callback_data=f"poststyle:sales:{product.id}")
        kb.button(text="💎 Nafis", callback_data=f"poststyle:premium:{product.id}")
        kb.button(text="⚡ Qisqa", callback_data=f"poststyle:minimal:{product.id}")
        kb.button(text="📣 Kanalga qayta yuborish", callback_data=f"repost:sales:{product.id}")
        kb.button(text="➕ Yana mahsulot qo'shish", callback_data="admin:new_product")
        kb.adjust(3, 1, 1)

        if pub["sent_count"] > 0:
            targets_str = ", ".join(html.escape(t) for t in pub["targets"])
            status_line = f"📣 <b>Kanal/guruhga post joylandi ({pub['sent_count']} ta):</b> {targets_str}"
        elif not pub["targets"]:
            status_line = (
                "ℹ️ <b>Kanal/guruh ulanmagan.</b> Avtomatik post yuborish uchun "
                "<code>/channel @kanalingiz</code> yuboring."
            )
        else:
            err_msg = html.escape("; ".join(pub["errors"][:2])) if pub["errors"] else "noma'lum xato"
            status_line = (
                f"⚠️ <b>Kanalga yuborilmadi:</b> {err_msg}\n"
                "<i>Botni kanal/guruhga admin qilganingizni tekshiring.</i>"
            )

        await target.answer(
            f"✅ <b>Mahsulot do'konga qo'shildi!</b>\n\n"
            f"{status_line}\n\n"
            f"<b>Post ko'rinishi:</b>\n"
            f"──────────────\n"
            f"{pub['caption']}",
            reply_markup=kb.as_markup(),
            parse_mode="HTML",
        )
    finally:
        db.close()


@dp.callback_query(F.data.startswith("newprod:"))
async def handle_new_product_callback(call: CallbackQuery):
    user_id = call.from_user.id
    action = call.data.split(":", 1)[1]
    if action == "cancel":
        new_product_drafts.pop(user_id, None)
        try:
            await call.message.edit_text("❌ Mahsulot qo'shish bekor qilindi.")
        except TelegramBadRequest:
            pass
        await call.answer("Bekor qilindi")
        return

    draft = new_product_drafts.get(user_id)
    if not draft:
        await call.answer("Jarayon topilmadi, /newproduct yuboring", show_alert=True)
        return

    if action == "skip_photo":
        draft["image_url"] = None
        draft["step"] = "name"
        await call.message.answer(
            "✏️ <b>Yangi mahsulot (2/5)</b>\n\nMahsulot <b>nomini</b> yozing:\nMasalan: <i>Ipak ko'ylak</i>",
            reply_markup=_new_product_cancel_kb(),
            parse_mode="HTML",
        )
        await call.answer()
    elif action.startswith("cat:"):
        slug = action.split(":", 1)[1]
        draft["category"] = slug
        draft["step"] = "price"
        await call.message.answer(
            "💰 <b>Yangi mahsulot (4/5)</b>\n\n"
            "Narxni so'mda yozing:\n"
            "• Oddiy narx: <code>250000</code>\n"
            "• Chegirmali narx (yangi va eski): <code>250000 320000</code>",
            reply_markup=_new_product_cancel_kb(),
            parse_mode="HTML",
        )
        await call.answer()
    elif action == "skip_details":
        draft["variants"] = [
            {"label": "Standart", "color": None, "price": draft["price"], "old_price": draft.get("old_price"), "stock_qty": 10}
        ]
        draft["description"] = ""
        new_product_drafts.pop(user_id, None)
        await call.answer("Saqlanmoqda...")
        await _finalize_new_product(call.message, user_id, draft)


@dp.callback_query(F.data.startswith("poststyle:"))
async def handle_post_style_callback(call: CallbackQuery):
    role = get_user_role(call.from_user.id)
    if role not in {"admin", "seller"}:
        await call.answer("Ruxsat yo'q", show_alert=True)
        return
    parts = call.data.split(":", 2)
    if len(parts) != 3:
        await call.answer("Noto'g'ri so'rov", show_alert=True)
        return
    _, style, product_id = parts
    if style not in {"sales", "premium", "minimal"}:
        style = "sales"
    db = SessionLocal()
    try:
        product = (
            db.query(models.Product)
            .options(joinedload(models.Product.variants))
            .filter(models.Product.id == product_id)
            .first()
        )
        if not product:
            await call.answer("Mahsulot topilmadi", show_alert=True)
            return
        snapshot = build_product_snapshot(product, db=db, actor_telegram_id=call.from_user.id, post_style=style)
        caption = format_product_post_caption(snapshot, style=style)
        style_names = {"sales": "🔥 Sotuvchan", "premium": "💎 Nafis butik", "minimal": "⚡ Qisqa minimal"}
        kb = InlineKeyboardBuilder()
        kb.button(text="🔥 Sotuvchan", callback_data=f"poststyle:sales:{product.id}")
        kb.button(text="💎 Nafis", callback_data=f"poststyle:premium:{product.id}")
        kb.button(text="⚡ Qisqa", callback_data=f"poststyle:minimal:{product.id}")
        kb.button(text=f"📣 Shu uslubda kanalga joylash", callback_data=f"repost:{style}:{product.id}")
        kb.button(text="➕ Yana mahsulot qo'shish", callback_data="admin:new_product")
        kb.adjust(3, 1, 1)
        try:
            await call.message.edit_text(
                f"✍️ <b>Post uslubi: {style_names[style]}</b>\n"
                f"──────────────\n"
                f"{caption}",
                reply_markup=kb.as_markup(),
                parse_mode="HTML",
            )
        except TelegramBadRequest:
            pass
        await call.answer(f"{style_names[style]} tanlandi")
    finally:
        db.close()


@dp.callback_query(F.data.startswith("repost:"))
async def handle_repost_callback(call: CallbackQuery):
    role = get_user_role(call.from_user.id)
    if role not in {"admin", "seller"}:
        await call.answer("Ruxsat yo'q", show_alert=True)
        return
    rest = call.data.split(":", 1)[1]
    if ":" in rest:
        style, product_id = rest.split(":", 1)
    else:
        style, product_id = "sales", rest
    if style not in {"sales", "premium", "minimal"}:
        style = "sales"
    db = SessionLocal()
    try:
        product = (
            db.query(models.Product)
            .options(joinedload(models.Product.variants))
            .filter(models.Product.id == product_id)
            .first()
        )
        if not product:
            await call.answer("Mahsulot topilmadi", show_alert=True)
            return
        actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == call.from_user.id).first()
        if role != "admin" and (not actor or product.seller_id != actor.id):
            await call.answer("Faqat o'zingizning mahsulotingizni joylaysiz", show_alert=True)
            return
        snapshot = build_product_snapshot(product, db=db, actor_telegram_id=call.from_user.id, post_style=style)
        pub = publish_product_post(snapshot, style=style)
        if pub["sent_count"] > 0:
            await call.answer(f"📣 {pub['sent_count']} ta kanal/guruhga joylandi ✓", show_alert=True)
        elif not pub["targets"]:
            await call.answer("Avval /channel @kanalingiz orqali kanal ulang", show_alert=True)
        else:
            await call.answer("Yuborishda xatolik. Botni kanalga admin qiling!", show_alert=True)
    finally:
        db.close()


@dp.message(lambda m: bool(m.from_user and m.from_user.id in new_product_drafts))
async def handle_new_product_step(message: Message):
    user_id = message.from_user.id
    draft = new_product_drafts.get(user_id)
    if not draft:
        return

    step = draft.get("step")
    if step == "photo":
        if message.photo:
            try:
                draft["image_url"] = await _save_bot_photo_to_frontend(message)
            except Exception as exc:
                logger.warning("Bot orqali rasm saqlanmadi: %s", exc)
                draft["image_url"] = None
            draft["step"] = "name"
            await message.answer(
                "✅ Rasm qabul qilindi!\n\n"
                "✏️ <b>Yangi mahsulot (2/5)</b>\n\nMahsulot <b>nomini</b> yozing:\nMasalan: <i>Ipak ko'ylak</i>",
                reply_markup=_new_product_cancel_kb(),
                parse_mode="HTML",
            )
            return
        await message.answer(
            "📸 Iltimos, mahsulot rasmini yuboring yoki «⏭ O'tkazib yuborish» tugmasini bosing.",
            reply_markup=_new_product_cancel_kb("newprod:skip_photo"),
        )
        return

    if step == "name":
        name = (message.text or "").strip()
        if len(name) < 2 or len(name) > 200:
            await message.answer("⚠️ Mahsulot nomini 2–200 belgi oralig'ida yozing.")
            return
        draft["name"] = name
        draft["step"] = "category"
        await _ask_category_step(message)
        return

    if step == "category":
        await _ask_category_step(message)
        return

    if step == "price":
        nums = re.findall(r"\d[\d\s]*", message.text or "")
        parsed = [int(re.sub(r"\s+", "", n)) for n in nums if re.sub(r"\s+", "", n)]
        if not parsed or parsed[0] <= 0:
            await message.answer("⚠️ Narxni raqam bilan yozing. Masalan: <code>250000</code>", parse_mode="HTML")
            return
        draft["price"] = parsed[0]
        draft["old_price"] = parsed[1] if len(parsed) > 1 and parsed[1] > parsed[0] else None
        draft["step"] = "details"
        await message.answer(
            "📏 <b>Yangi mahsulot (5/5)</b>\n\n"
            "O'lcham, rang, soni va qisqa tavsifni yozing (yoki o'tkazib yuboring):\n\n"
            "Namuna:\n"
            "<code>S, M, L | Oq, Qora | 10\nYengil va nafis tabiiy mato</code>\n\n"
            "<i>Yoki shunchaki mahsulot haqida 1–2 qator qisqa tavsif yozing.</i>",
            reply_markup=_new_product_cancel_kb("newprod:skip_details"),
            parse_mode="HTML",
        )
        return

    if step == "details":
        variants, desc = _parse_new_product_details(message.text or "", draft["price"], draft.get("old_price"))
        draft["variants"] = variants
        draft["description"] = desc
        new_product_drafts.pop(user_id, None)
        await _finalize_new_product(message, user_id, draft)


@dp.message()
async def fallback_message(message: Message):
    role = get_user_role(message.from_user.id) if message.from_user else None
    await message.answer(
        "Quyidagi tugmalar orqali do'kondan foydalanishingiz mumkin 👇",
        reply_markup=shop_keyboard(settings.WEBAPP_URL, role=role),
    )


async def main():
    Base.metadata.create_all(bind=engine)
    if not is_valid_bot_token(settings.BOT_TOKEN) or bot is None:
        logger.warning(
            "Haqiqiy BOT_TOKEN backend/.env faylida ko'rsatilmagan. "
            "BotFather'dan olingan tokenni BOT_TOKEN=... sifatida kiriting va konteynerni qayta ishga tushiring."
        )
        # Keep container alive without crash-looping while waiting for BOT_TOKEN configuration
        await asyncio.Event().wait()
        return

    try:
        await setup_bot_commands(bot)
        if settings.USE_WEBHOOK:
            if not settings.WEBAPP_URL:
                raise RuntimeError("USE_WEBHOOK=true bo'lsa WEBAPP_URL kerak")
            webhook_url = settings.WEBAPP_URL.rstrip("/") + "/telegram/webhook"
            await delete_webhook_with_retry()
            await bot.set_webhook(
                webhook_url,
                secret_token=settings.WEBHOOK_SECRET or None,
                drop_pending_updates=True,
            )
            logger.info("Bot webhook rejimida ishga tushdi: %s", webhook_url)
            return

        await delete_webhook_with_retry()
        logger.info("Bot polling rejimida ishga tushdi; avvalgi webhook o'chirildi.")
        await dp.start_polling(bot)
    except TelegramUnauthorizedError:
        logger.error(
            "BOT_TOKEN Telegram API tomonidan rad etildi (Unauthorized). "
            "backend/.env faylidagi tokenni tekshiring."
        )
        await asyncio.Event().wait()
    finally:
        if bot is not None:
            await bot.session.close()


if __name__ == "__main__":
    asyncio.run(main())
