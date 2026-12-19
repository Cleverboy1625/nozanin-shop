from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import html
import io
import json
import re
from sqlalchemy.orm import Session
from sqlalchemy import func
import httpx
from . import models
from .config import settings, get_admin_ids_from_env, get_product_chat_ids
from .copywriting import COLOR_LABELS, VALID_STYLES, generate_product_post_copy
from pathlib import Path
import logging

try:
    from PIL import Image
except ImportError:
    Image = None


logger = logging.getLogger(__name__)


def money(n: int) -> str:
    return f"{n:,}".replace(",", " ") + " so'm"


def build_daily_report(db: Session, day: date) -> dict:
    local_timezone = ZoneInfo(settings.TIMEZONE)
    local_start = datetime.combine(day, datetime.min.time(), tzinfo=local_timezone)
    start = local_start.astimezone(timezone.utc).replace(tzinfo=None)
    end = (local_start + timedelta(days=1)).astimezone(timezone.utc).replace(tzinfo=None)

    orders = (
        db.query(models.Order)
        .filter(models.Order.created_at >= start, models.Order.created_at < end)
        .filter(models.Order.status != "bekor")
        .all()
    )
    orders_count = len(orders)
    revenue = sum(o.total for o in orders)

    tally = {}
    items_sold = 0
    for o in orders:
        for it in o.items:
            items_sold += it.qty
            tally[it.product_name] = tally.get(it.product_name, 0) + it.qty
    top = sorted(tally.items(), key=lambda x: x[1], reverse=True)[:3]

    lines = [
        f"📊 Kunlik hisobot — {day.isoformat()}",
        "",
        f"Buyurtmalar soni: {orders_count} ta",
        f"Umumiy tushum: {money(revenue)}",
        f"Sotilgan mahsulotlar: {items_sold} dona",
        "",
        "Top mahsulotlar:",
    ]
    if top:
        for i, (name, qty) in enumerate(top, 1):
            lines.append(f"{i}. {name} — {qty} dona")
    else:
        lines.append("Bugun sotuv bo'lmadi")

    report_text = "\n".join(lines)
    return {
        "date": day.isoformat(),
        "orders_count": orders_count,
        "revenue": revenue,
        "items_sold": items_sold,
        "top_products": [{"name": n, "qty": q} for n, q in top],
        "report_text": report_text,
    }


def send_telegram_message(chat_id, text: str) -> bool:
    if not settings.BOT_TOKEN:
        logger.warning("Telegram xabari yuborilmadi: BOT_TOKEN sozlanmagan")
        return False

    url = f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendMessage"
    try:
        response = httpx.post(url, json={"chat_id": chat_id, "text": text}, timeout=15)
        if response.status_code != 200:
            logger.warning("Telegram xabari yuborilmadi (chat_id=%s, status=%s)", chat_id, response.status_code)
            return False
        return True
    except httpx.HTTPError as exc:
        logger.warning("Telegram API xabari yuborilmadi (chat_id=%s): %s", chat_id, exc)
        return False


def _brand_banner_path():
    path = Path(__file__).resolve().parents[2] / "frontend" / "product-images" / "mahliyo-banner.jpg"
    return path if path.is_file() else None


def send_brand_banner(chat_id) -> bool:
    if not settings.BOT_TOKEN:
        return False
    caption = (
        "🌸 <b>Mahliyo</b> 🌸\n\n"
        "Ayollar kiyimi va nafis parfyumeriya do'koni.\n"
        "Yangi uslub, yangi kayfiyat.\n\n"
        "🛍 Sevimli mahsulotingizni tanlang va buyurtma bering."
    )
    payload = {"chat_id": chat_id, "caption": caption, "parse_mode": "HTML"}
    banner_path = _brand_banner_path()
    try:
        if banner_path:
            with banner_path.open("rb") as image:
                response = httpx.post(
                    f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                    data=payload,
                    files={"photo": (banner_path.name, image, "image/jpeg")},
                    timeout=20,
                )
        elif settings.BRAND_BANNER_URL:
            payload["photo"] = settings.BRAND_BANNER_URL
            response = httpx.post(
                f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                json=payload,
                timeout=20,
            )
        else:
            return send_telegram_message(chat_id, caption.replace("<b>", "").replace("</b>", ""))
        return response.status_code == 200
    except httpx.HTTPError:
        return False


def normalize_chat_target(raw: str) -> str:
    value = (raw or "").strip()
    if not value:
        return ""
    value = re.sub(r"^https?://t\.me/", "@", value, flags=re.IGNORECASE)
    value = re.sub(r"^t\.me/", "@", value, flags=re.IGNORECASE)
    if value.startswith("@"):
        handle = value.split("?", 1)[0].split("/", 1)[0].strip()
        return handle if len(handle) > 1 else ""
    return value


def parse_chat_targets(*raw_values) -> list[str]:
    targets: list[str] = []
    seen: set[str] = set()
    for raw in raw_values:
        if not raw:
            continue
        items = raw if isinstance(raw, (list, tuple, set)) else re.split(r"[,;\n]+", str(raw))
        for item in items:
            normalized = normalize_chat_target(str(item))
            if not normalized:
                continue
            key = normalized.lower()
            if key not in seen:
                seen.add(key)
                targets.append(normalized)
    return targets


def resolve_product_chat_targets(
    db: Session,
    seller_id: str | None = None,
    actor_telegram_id: int | None = None,
) -> list[str]:
    """Resolve seller channel, actor channel, store channel, and env PRODUCT_CHAT_IDS."""
    raw_sources = []
    if seller_id:
        seller = db.get(models.Admin, seller_id)
        if seller and seller.channel_id:
            raw_sources.append(seller.channel_id)
    if actor_telegram_id:
        actor = db.query(models.Admin).filter(models.Admin.telegram_user_id == actor_telegram_id).first()
        if actor and actor.channel_id:
            raw_sources.append(actor.channel_id)
    store_row = db.get(models.StoreSettings, "default")
    if store_row and getattr(store_row, "channel_id", ""):
        raw_sources.append(store_row.channel_id)
    raw_sources.extend(get_product_chat_ids())
    return parse_chat_targets(*raw_sources)


def build_product_snapshot(
    product,
    db: Session | None = None,
    actor_telegram_id: int | None = None,
    post_style: str = "sales",
) -> dict:
    """Build a self-contained dict snapshot for background or manual Telegram channel posting."""
    store_name = "Mahliyo"
    bot_username = ""
    city = "Toshkent"
    delivery_note = "1 kunda yetkazish"
    phone = ""
    seller_name = None
    chat_ids: list[str] = []

    if db is not None:
        store_row = db.get(models.StoreSettings, "default")
        if store_row:
            store_name = store_row.store_name or store_name
            bot_username = (store_row.telegram_username or "").strip()
            city = store_row.city or city
            delivery_note = store_row.delivery_note or delivery_note
            phone = (store_row.phone or "").strip()
        if getattr(product, "seller_id", None):
            seller = db.get(models.Admin, product.seller_id)
            if seller:
                if seller.full_name:
                    seller_name = seller.full_name
                if seller.phone:
                    phone = seller.phone.strip()
        chat_ids = resolve_product_chat_targets(
            db,
            seller_id=getattr(product, "seller_id", None),
            actor_telegram_id=actor_telegram_id,
        )
    else:
        chat_ids = parse_chat_targets(get_product_chat_ids())

    return {
        "id": getattr(product, "id", None),
        "name": product.name,
        "category": getattr(product, "category", "") or "",
        "emoji": getattr(product, "emoji", None) or "🛍",
        "description": getattr(product, "description", "") or "",
        "image_url": getattr(product, "image_url", None),
        "store_name": store_name,
        "seller_name": seller_name,
        "bot_username": bot_username,
        "city": city,
        "delivery_note": delivery_note,
        "phone": phone,
        "post_style": post_style if post_style in VALID_STYLES else "sales",
        "chat_ids": chat_ids,
        "variants": [
            {
                "label": v.label,
                "color": v.color,
                "price": v.price,
                "old_price": getattr(v, "old_price", None),
                "stock_qty": v.stock_qty,
            }
            for v in (product.variants or [])
        ],
    }


def format_product_post_caption(product_data: dict, style: str | None = None) -> str:
    """Format a polished Uzbek copywriting HTML post for Telegram channels and groups."""
    chosen = style or product_data.get("post_style") or "sales"
    return generate_product_post_copy(product_data, style=chosen)


def _build_product_post_markup(product_data: dict) -> dict | None:
    """Build a channel-compatible inline URL button (Telegram forbids web_app buttons in channels)."""
    product_id = product_data.get("id")
    raw_handle = (product_data.get("bot_username") or "").strip().lstrip("@")
    order_url = None
    if raw_handle and re.match(r"^[A-Za-z0-9_]{3,}$", raw_handle):
        if raw_handle.lower().endswith("bot") and product_id:
            order_url = f"https://t.me/{raw_handle}?start=prod_{product_id}"
        else:
            order_url = f"https://t.me/{raw_handle}"
    elif settings.WEBAPP_URL and settings.WEBAPP_URL.startswith("https://"):
        order_url = settings.WEBAPP_URL

    if not order_url:
        return None
    return {
        "inline_keyboard": [
            [{"text": "🛍 Buyurtma berish", "url": order_url}],
        ]
    }


def _find_local_frontend_image(raw_image_url: str | None) -> Path | None:
    if not raw_image_url or not raw_image_url.startswith("/"):
        return None
    rel = raw_image_url.lstrip("/")
    for depth in (1, 2):
        try:
            candidate = Path(__file__).resolve().parents[depth] / "frontend" / rel
            if candidate.is_file():
                return candidate
        except IndexError:
            continue
    return None


def _prepare_photo_upload(local_image: Path) -> tuple[str, bytes, str]:
    raw_bytes = local_image.read_bytes()
    suffix = local_image.suffix.lower()
    if suffix == ".webp" and Image is not None:
        try:
            with Image.open(io.BytesIO(raw_bytes)) as img:
                if img.mode in ("RGBA", "LA", "P"):
                    bg = Image.new("RGB", img.size, (255, 255, 255))
                    rgba = img.convert("RGBA")
                    bg.paste(rgba, mask=rgba.split()[-1])
                    rgb = bg
                else:
                    rgb = img.convert("RGB")
                out = io.BytesIO()
                rgb.save(out, format="JPEG", quality=88)
                return (f"{local_image.stem}.jpg", out.getvalue(), "image/jpeg")
        except Exception:
            pass
    mime = "image/png" if suffix == ".png" else "image/jpeg"
    return (local_image.name, raw_bytes, mime)


def publish_product_post(
    product_data: dict,
    chat_ids: list[str] | None = None,
    style: str | None = None,
    custom_caption: str | None = None,
) -> dict:
    """Publish a formatted product post (photo + copywriting caption + order button) to Telegram channels/groups."""
    targets = parse_chat_targets(chat_ids if chat_ids is not None else product_data.get("chat_ids") or get_product_chat_ids())
    caption = (custom_caption or "").strip()[:1020] if custom_caption and custom_caption.strip() else format_product_post_caption(product_data, style=style)
    if not caption:
        return {"ok": False, "sent_count": 0, "targets": targets, "caption": "", "errors": ["Mahsulot narxi topilmadi"]}
    if not targets:
        return {"ok": False, "sent_count": 0, "targets": [], "caption": caption, "errors": ["Kanal yoki guruh ulanmagan"]}
    if not settings.BOT_TOKEN:
        return {"ok": False, "sent_count": 0, "targets": targets, "caption": caption, "errors": ["BOT_TOKEN sozlanmagan"]}

    reply_markup = _build_product_post_markup(product_data)
    base_url = settings.WEBAPP_URL.rstrip("/")
    raw_image_url = product_data.get("image_url")
    image_url = f"{base_url}{raw_image_url}" if raw_image_url and raw_image_url.startswith("/") else raw_image_url
    local_image = _find_local_frontend_image(raw_image_url)
    upload_tuple = _prepare_photo_upload(local_image) if local_image else None

    sent = 0
    errors: list[str] = []
    for chat_id in targets:
        try:
            if upload_tuple:
                fname, fbytes, fmime = upload_tuple
                data = {"chat_id": chat_id, "caption": caption, "parse_mode": "HTML"}
                if reply_markup:
                    data["reply_markup"] = json.dumps(reply_markup, ensure_ascii=False)
                response = httpx.post(
                    f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                    data=data,
                    files={"photo": (fname, io.BytesIO(fbytes), fmime)},
                    timeout=20,
                )
            elif image_url:
                payload = {
                    "chat_id": chat_id,
                    "photo": image_url,
                    "caption": caption,
                    "parse_mode": "HTML",
                }
                if reply_markup:
                    payload["reply_markup"] = reply_markup
                response = httpx.post(
                    f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                    json=payload,
                    timeout=20,
                )
            else:
                payload = {
                    "chat_id": chat_id,
                    "text": caption,
                    "parse_mode": "HTML",
                    "disable_web_page_preview": True,
                }
                if reply_markup:
                    payload["reply_markup"] = reply_markup
                response = httpx.post(
                    f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendMessage",
                    json=payload,
                    timeout=15,
                )

            if response.status_code == 200:
                sent += 1
            else:
                desc = ""
                try:
                    desc = response.json().get("description") or ""
                except Exception:
                    desc = response.text[:120]
                logger.warning("Mahsulot posti yuborilmadi (chat_id=%s, status=%s): %s", chat_id, response.status_code, desc)
                errors.append(f"{chat_id}: {desc or response.status_code}")
        except httpx.HTTPError as exc:
            logger.warning("Mahsulot posti yuborilmadi (chat_id=%s): %s", chat_id, exc)
            errors.append(f"{chat_id}: tarmoq xatosi")

    return {
        "ok": sent > 0,
        "sent_count": sent,
        "targets": targets,
        "caption": caption,
        "errors": errors,
    }


def send_product_post_data(product_data: dict) -> int:
    """Publish a newly added product snapshot to all resolved channel/group chats."""
    return publish_product_post(product_data)["sent_count"]


def send_product_post(product, db: Session | None = None) -> int:
    """Publish a newly added product ORM instance to all configured channel/group chats."""
    return send_product_post_data(build_product_snapshot(product, db=db))


def get_admin_telegram_ids(db: Session) -> set[int]:
    admin_ids = set(get_admin_ids_from_env())
    admin_ids.update(
        admin.telegram_user_id
        for admin in db.query(models.Admin).filter(models.Admin.role == "admin").all()
    )
    return admin_ids


def send_telegram_messages_batch(messages: list[tuple[int, str]]) -> None:
    """Send multiple (chat_id, text) notifications safely (suitable for BackgroundTasks)."""
    for chat_id, text in messages:
        send_telegram_message(chat_id, text)


def send_broadcast_messages(chat_ids: list[int], text: str, image_url: str | None = None) -> int:
    """Send a broadcast announcement (optionally with an image) to all given Telegram chat IDs."""
    if not settings.BOT_TOKEN or not chat_ids:
        return 0
    sent = 0
    resolved_url = None
    local_image = None
    if image_url:
        if image_url.startswith("/"):
            candidate = Path(__file__).resolve().parents[2] / "frontend" / image_url.lstrip("/")
            if candidate.is_file():
                local_image = candidate
            else:
                resolved_url = f"{settings.WEBAPP_URL.rstrip('/')}{image_url}"
        else:
            resolved_url = image_url

    for chat_id in chat_ids:
        try:
            if local_image:
                with local_image.open("rb") as img:
                    resp = httpx.post(
                        f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                        data={"chat_id": chat_id, "caption": text[:1024]},
                        files={"photo": (local_image.name, img, "image/jpeg")},
                        timeout=20,
                    )
                if resp.status_code == 200:
                    sent += 1
            elif resolved_url:
                resp = httpx.post(
                    f"https://api.telegram.org/bot{settings.BOT_TOKEN}/sendPhoto",
                    json={"chat_id": chat_id, "photo": resolved_url, "caption": text[:1024]},
                    timeout=15,
                )
                if resp.status_code == 200:
                    sent += 1
            else:
                if send_telegram_message(chat_id, text):
                    sent += 1
        except httpx.HTTPError:
            continue
    return sent


def format_low_stock_text(low_stock_items) -> str:
    if not low_stock_items:
        return ""
    lines = ["⚠️ Ombor zaxirasi kamaymoqda:\n"]
    seen = set()
    for item in low_stock_items:
        key = (item["product_name"], item["variant_label"])
        if key in seen:
            continue
        seen.add(key)
        lines.append(f"• {item['product_name']} ({item['variant_label']}) — {item['stock_qty']} dona qoldi")
    return "\n".join(lines)


def notify_admins(db: Session, text: str):
    # Har bir sotuvchiga barcha buyurtmalar yuborilmasin: adminlar umumiy
    # xabarni, sotuvchi esa faqat o'ziga tegishli buyurtmani oladi.
    for telegram_user_id in get_admin_telegram_ids(db):
        send_telegram_message(telegram_user_id, text)


LOW_STOCK_THRESHOLD = 3


def notify_low_stock_admins(db: Session, low_stock_items):
    """Zaxira kamaygan variantlar ro'yxatini adminlarga Telegram orqali yuboradi."""
    text = format_low_stock_text(low_stock_items)
    if text:
        notify_admins(db, text)


def send_daily_report_to_admins(db: Session):
    report_day = datetime.now(ZoneInfo(settings.TIMEZONE)).date()
    report = build_daily_report(db, report_day)
    notify_admins(db, report["report_text"])
    return report


def send_courier_plans(db: Session):
    """Kuryerga faqat o'ziga biriktirilgan olib ketish nuqtalarini yuboradi."""
    couriers = db.query(models.Admin).filter(models.Admin.role == "courier").all()
    for courier in couriers:
        orders = db.query(models.Order).filter(
            models.Order.courier_id == courier.id,
            models.Order.status.in_(["yangi", "tayyor"]),
        ).all()
        if not orders:
            continue
        groups = {}
        for order in orders:
            groups.setdefault(order.seller_id, []).append(order)
        lines = ["🛵 Olinadigan buyurtmalaringiz:"]
        for _, group in groups.items():
            seller = group[0].seller
            name = seller.full_name if seller and seller.full_name else "Sotuvchi"
            phone = seller.phone if seller and seller.phone else "Telefon kiritilmagan"
            location = (f"https://maps.google.com/?q={seller.latitude},{seller.longitude}"
                        if seller and seller.latitude and seller.longitude else "Lokatsiya kiritilmagan")
            lines.append(f"\n• {name} — {len(group)} ta buyurtma\n📞 {phone}\n📍 {location}")
        lines.append("\nBatafsil: botga /courier yuboring.")
        send_telegram_message(courier.telegram_user_id, "\n".join(lines))


def reset_daily_order_capacity(db: Session):
    staff = db.query(models.Admin).filter(models.Admin.role.in_(["seller", "courier"])).all()
    for person in staff:
        person.remaining_order_slots = person.daily_order_limit
    db.commit()


def send_abandoned_cart_reminders(db: Session, idle_minutes: int = 120) -> int:
    """Savatida mahsulot qolib ketgan mijozlarga bir martalik eslatma yuboradi."""
    cutoff = datetime.utcnow() - timedelta(minutes=idle_minutes)
    stale_items = (
        db.query(models.CartItem)
        .filter(
            models.CartItem.reminded_at.is_(None),
            models.CartItem.updated_at <= cutoff,
        )
        .all()
    )
    if not stale_items:
        return 0

    grouped: dict[int, list[models.CartItem]] = {}
    for item in stale_items:
        grouped.setdefault(item.telegram_user_id, []).append(item)

    reminded_users = 0
    now = datetime.utcnow()
    for user_id, items in grouped.items():
        lines = ["🛒 Savatingizda sizni kutayotgan mahsulotlar bor!\n"]
        total = 0
        valid_any = False
        for it in items:
            product = db.get(models.Product, it.product_id)
            variant = db.get(models.Variant, it.variant_id) if it.variant_id else None
            if not product:
                continue
            price = variant.price if variant else (product.variants[0].price if product.variants else 0)
            label = f" ({variant.label})" if variant else ""
            lines.append(f"• {product.name}{label} × {it.qty} — {money(price * it.qty)}")
            total += price * it.qty
            valid_any = True
        if not valid_any:
            continue
        lines.append(f"\nJami: {money(total)}")
        lines.append("Mahsulotlar tugab qolmasidan buyurtmani rasmiylashtiring! 👇")
        if send_telegram_message(user_id, "\n".join(lines)):
            reminded_users += 1
        for it in items:
            it.reminded_at = now
    db.commit()
    return reminded_users
