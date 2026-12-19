from typing import Optional
from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton, WebAppInfo

DEFAULT_WEBAPP_URL = "https://nozanin-shoping.onrender.com"


def resolve_webapp_url(webapp_url: str) -> str:
    if not webapp_url or not webapp_url.startswith("https://") or "your-render" in webapp_url or "example.com" in webapp_url:
        return DEFAULT_WEBAPP_URL
    return webapp_url.rstrip("/")


def shop_keyboard(webapp_url: str, role: Optional[str] = None, lang: str = "uz") -> InlineKeyboardMarkup:
    url = resolve_webapp_url(webapp_url)
    ru = lang == "ru"
    rows = [
        [InlineKeyboardButton(text="🛍 Открыть магазин" if ru else "🛍 Do'konni ochish", web_app=WebAppInfo(url=url))],
        [
            InlineKeyboardButton(text="📦 Каталог" if ru else "📦 Katalog", callback_data="menu:catalog"),
            InlineKeyboardButton(text="🧾 Мои заказы" if ru else "🧾 Buyurtmalarim", callback_data="menu:orders"),
        ],
        [
            InlineKeyboardButton(text="📞 Контакты" if ru else "📞 Aloqa", callback_data="menu:contact"),
            InlineKeyboardButton(text="❓ Помощь" if ru else "❓ Yordam", callback_data="menu:help"),
        ],
        [InlineKeyboardButton(text="🌐 Til: O'zbek / Русский", callback_data="menu:lang")],
    ]
    if role in {"admin", "seller"}:
        rows.append([InlineKeyboardButton(text="📊 Панель управления" if ru else "📊 Boshqaruv hisoboti", callback_data="menu:admin")])
    elif role == "courier":
        rows.append([InlineKeyboardButton(text="🛵 Заказы курьера" if ru else "🛵 Kuryer buyurtmalari", callback_data="menu:courier")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def language_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [
            InlineKeyboardButton(text="🇺🇿 O'zbekcha", callback_data="lang:uz"),
            InlineKeyboardButton(text="🇷🇺 Русский", callback_data="lang:ru"),
        ],
        [InlineKeyboardButton(text="⬅️ Orqaga / Назад", callback_data="menu:home")],
    ])


def categories_keyboard(categories: list, webapp_url: str) -> InlineKeyboardMarkup:
    url = resolve_webapp_url(webapp_url)
    rows = []
    row = []
    for cat in categories:
        icon = getattr(cat, "icon", "✨") or "✨"
        name = getattr(cat, "name", "")
        slug = getattr(cat, "slug", "")
        row.append(InlineKeyboardButton(text=f"{icon} {name}", callback_data=f"cat:{slug}"))
        if len(row) == 2:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    rows.append([InlineKeyboardButton(text="🛍 To'liq do'konni ochish", web_app=WebAppInfo(url=url))])
    rows.append([InlineKeyboardButton(text="⬅️ Bosh menyu", callback_data="menu:home")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def category_products_keyboard(products: list, webapp_url: str) -> InlineKeyboardMarkup:
    url = resolve_webapp_url(webapp_url)
    rows = []
    for product in products[:10]:
        prices = [v.price for v in (product.variants or [])]
        price_hint = f" · {min(prices):,} so'm".replace(",", " ") if prices else ""
        emoji = product.emoji or "🛍"
        rows.append([
            InlineKeyboardButton(
                text=f"{emoji} {product.name[:32]}{price_hint}",
                callback_data=f"prod:{product.id}",
            )
        ])
    rows.append([
        InlineKeyboardButton(text="⬅️ Kategoriyalar", callback_data="menu:catalog"),
        InlineKeyboardButton(text="🛍 Do'kon", web_app=WebAppInfo(url=url)),
    ])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def product_detail_keyboard(category_slug: str, webapp_url: str) -> InlineKeyboardMarkup:
    url = resolve_webapp_url(webapp_url)
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="🛒 Mini App orqali buyurtma berish", web_app=WebAppInfo(url=url))],
        [
            InlineKeyboardButton(text="⬅️ Orqaga", callback_data=f"cat:{category_slug}"),
            InlineKeyboardButton(text="🏠 Bosh menyu", callback_data="menu:home"),
        ],
    ])


def admin_panel_keyboard(webapp_url: str) -> InlineKeyboardMarkup:
    url = resolve_webapp_url(webapp_url)
    return InlineKeyboardMarkup(inline_keyboard=[
        [
            InlineKeyboardButton(text="➕ Yangi mahsulot", callback_data="admin:new_product"),
            InlineKeyboardButton(text="📢 Kanal / guruh", callback_data="admin:channel"),
        ],
        [
            InlineKeyboardButton(text="🔄 Yangilash", callback_data="menu:admin"),
            InlineKeyboardButton(text="⚠️ Kam qoldiqlar", callback_data="admin:low_stock"),
        ],
        [InlineKeyboardButton(text="📨 Kunlik hisobotni yuborish", callback_data="admin:send_report")],
        [InlineKeyboardButton(text="🔑 Admin panelni ochish", web_app=WebAppInfo(url=url))],
    ])
