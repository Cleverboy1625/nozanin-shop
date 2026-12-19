"""
Professional Uzbek e-commerce copywriting generator for Telegram channel/group product posts.

Generates high-converting AIDA-structured Telegram HTML posts in 3 distinct styles:
- sales   : Energetic, conversion-focused (default — highlights savings, urgency, benefits, CTA)
- premium : Refined boutique storytelling with Telegram <blockquote> styling
- minimal : Ultra-crisp modern card for fast mobile scannability
"""
from __future__ import annotations

import hashlib
import html
import os
import re
from typing import Optional

import httpx


COLOR_LABELS = {
    "#ffffff": "Oq",
    "#000000": "Qora",
    "#2563eb": "Ko'k",
    "#ef4444": "Qizil",
    "#16a34a": "Yashil",
    "#eab308": "Sariq",
    "#ec4899": "Pushti",
    "#7000ff": "Binafsha",
    "#92400e": "Jigarrang",
    "#6b7280": "Kulrang",
}

CATEGORY_COPY = {
    "kiyim": {
        "hooks": [
            "OBRAZINGIZGA NAFIS URG'U — YANGI KOLLEKSIYA",
            "HAR KUNGI ZAMONAVIY USLUB — YANGI KELDI",
            "NAFISLIK VA QULAYLIK BIR JOYDA",
        ],
        "premium_hooks": [
            "YANGI MAVSUM · NAFIS KOLLEKSIYA",
            "BUTIK TANLOVI · ZAMONAVIY OBRAZ",
        ],
        "benefits": [
            "Qulay bichim, sifatli mato va har qanday uchrashuvda ishonchli ko'rinish.",
            "Kundalik hamda bayramona obrazingizni bir zumda boyitadigan tanlov.",
            "Tanaga yoqimli mato va zamonaviy fason — o'zingizni erkin his qiling.",
        ],
        "tags": ["#kiyim", "#yangi_kolleksiya"],
    },
    "parfyum": {
        "hooks": [
            "UNUTILMAS IFOR — E'TIBOR MARKAZIDA BO'LING",
            "O'ZIGA XOS NOZIK IFOR — YANGI KELDI",
            "KUN BO'YI SAQLANADIGAN NAFIS ATIR",
        ],
        "premium_hooks": [
            "UNUTILMAS IFOR · YANGI KOLLEKSIYA",
            "ATIR SAN'ATI · O'ZINGIZGA XOS IZ",
        ],
        "benefits": [
            "Birinchi soniyadanoq rom etuvchi ifor — kun bo'yi nafis iz qoldiradi.",
            "O'zingiz yoki yaqiningiz uchun unutilmas va didli sovg'a tanlovi.",
            "Yengil, jozibali va barqaror nota — har bir uchrashuvga mos.",
        ],
        "tags": ["#parfyum", "#atir"],
    },
    "aksessuar": {
        "hooks": [
            "STILINGIZNI TO'LDIRUVCHI MUKAMMAL DETAL",
            "OBRAZINGIZGA YORQIN AKSENT — YANGI KELDI",
        ],
        "premium_hooks": [
            "DIDLI DETALLAR · YANGI KOLLEKSIYA",
        ],
        "benefits": [
            "Kichik detal — katta taassurot. Har qanday kiyim bilan uyg'unlashadi.",
            "Sifatli ishlov va zamonaviy dizayn — har kuni zavq bilan taqasiz.",
        ],
        "tags": ["#aksessuar", "#uslub"],
    },
    "poyabzal": {
        "hooks": [
            "HAR BIR QADAMDA QULAYLIK VA ZAMONAVIYLIK",
            "YENGIL VA CHIDAMLI YANGI MODEL",
        ],
        "premium_hooks": [
            "QULAYLIK VA DID · YANGI MODEL",
        ],
        "benefits": [
            "Uzoq yurishda ham charchatmaydigan qulay qolip va zamonaviy ko'rinish.",
            "Sifatli taglik va nafis dizayn — har kungi faol hayot uchun ideal.",
        ],
        "tags": ["#poyabzal", "#qulaylik"],
    },
    "kosmetika": {
        "hooks": [
            "TABIIY GO'ZALLIK VA PARVARISH SIRI",
            "TERINGIZ UCHUN NAFIS PARVARISH — YANGI KELDI",
        ],
        "premium_hooks": [
            "GO'ZALLIK MAROSIMI · YANGI KELDI",
        ],
        "benefits": [
            "Yengil tekstura va ko'zga ko'rinarli natija — kundalik parvarishingiz uchun.",
            "O'zingizga g'amxo'rlik qilishning eng yoqimli va samarali usuli.",
        ],
        "tags": ["#kosmetika", "#parvarish"],
    },
    "uy": {
        "hooks": [
            "UYINGIZGA SHINAMLIK VA QULAYLIK",
            "HAR KUNGI RO'ZG'ORDA ENG KERAKLI TANLOV",
        ],
        "premium_hooks": [
            "SHINAM UY · YANGI TANLOV",
        ],
        "benefits": [
            "Sifatli material va foydali dizayn — uyingizni yanada shinam qiladi.",
            "Kundalik ishlaringizni yengillashtiradigan amaliy va chiroyli yechim.",
        ],
        "tags": ["#uy_uchun", "#shinamlik"],
    },
}

DEFAULT_CATEGORY_COPY = {
    "hooks": [
        "YANGI KELGAN HIT MAHSULOT",
        "XARIDORLAR TANLOVI — YANGI KELDI",
        "SIFATLI VA HAMYONBOP YANGI TAKLIF",
    ],
    "premium_hooks": [
        "MAXSUS TANLOV · YANGI KELDI",
        "SIFAT VA DID · YANGI KOLLEKSIYA",
    ],
    "benefits": [
        "Yuqori sifat, chiroyli dizayn va kundalik foydalanish uchun qulay tanlov.",
        "O'zingiz va yaqinlaringiz uchun munosib hamda foydali xarid.",
    ],
    "tags": ["#yangi_mahsulot"],
}

SALES_CTAS = [
    "Yoqdimi? Tugab qolmasidan hoziroq buyurtma bering!",
    "Bir necha soniyada buyurtma bering — kuryer eshigingizgacha yetkazadi!",
    "Tanlang va rasmiylashtiring — to'lov mahsulot qo'lingizga yetganda!",
]

PREMIUM_CTAS = [
    "Batafsil ko'rish va buyurtma berish uchun pastdagi tugmani bosing",
    "O'zingizga mos o'lchamni tanlash uchun do'konni oching",
]

VALID_STYLES = {"sales", "premium", "minimal"}


def _fmt_money(amount: int) -> str:
    return f"{int(amount):,}".replace(",", " ") + " so'm"


def _pick(items: list[str], seed: str) -> str:
    if not items:
        return ""
    digest = hashlib.md5(seed.encode("utf-8", errors="ignore")).hexdigest()
    return items[int(digest[:8], 16) % len(items)]


def _clean_teaser(text: str, max_len: int = 210) -> str:
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return ""
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 1].rstrip(" ,;:-") + "…"


def _escape(val: str) -> str:
    return html.escape(str(val), quote=False)


def _extract_product_metrics(product_data: dict) -> dict:
    variants = product_data.get("variants") or []
    prices = [int(v["price"]) for v in variants if v.get("price")]
    if not prices:
        return {}

    min_price, max_price = min(prices), max(prices)
    best_discount = 0
    best_old_price = None
    best_savings = 0
    for v in variants:
        p = int(v.get("price") or 0)
        op = int(v.get("old_price") or 0)
        if p > 0 and op > p:
            pct = round((op - p) * 100 / op)
            savings = op - p
            if pct > best_discount or (pct == best_discount and savings > best_savings):
                best_discount = pct
                best_old_price = op
                best_savings = savings

    sizes: list[str] = []
    colors: list[str] = []
    for v in variants:
        lbl = str(v.get("label") or "").strip()
        if lbl and lbl not in sizes:
            sizes.append(lbl)
        raw_c = str(v.get("color") or "").strip()
        if raw_c:
            pretty = COLOR_LABELS.get(raw_c.lower(), raw_c)
            if pretty not in colors:
                colors.append(pretty)

    total_stock = sum(int(v.get("stock_qty") or 0) for v in variants)
    return {
        "min_price": min_price,
        "max_price": max_price,
        "best_discount": best_discount,
        "best_old_price": best_old_price,
        "best_savings": best_savings,
        "sizes": sizes,
        "colors": colors,
        "total_stock": total_stock,
    }


def _optional_ai_pitch(product_data: dict, metrics: dict, style: str) -> Optional[str]:
    """Optionally craft a 1-2 sentence Uzbek sales pitch via Gemini API if GEMINI_API_KEY is set."""
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        return None
    name = product_data.get("name") or ""
    desc = product_data.get("description") or ""
    category = product_data.get("category") or ""
    style_hint = {
        "sales": "sotuvchan, iliq va xaridga undovchi",
        "premium": "nafis, premium butik uslubida",
        "minimal": "juda qisqa, zamonaviy 1 jumlali",
    }.get(style, "sotuvchan")
    prompt = (
        f"O'zbek tilida (lotin yozuvida) Telegram savdo kanali uchun {style_hint} "
        f"1-2 ta qisqa va ta'sirchan jumla yoz (maksimal 180 belgi, HTML va narx yozma, faqat matn). "
        f"Mahsulot: {name}. Kategoriya: {category}. Tavsif: {desc}."
    )
    try:
        resp = httpx.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={api_key}",
            json={"contents": [{"parts": [{"text": prompt}]}]},
            timeout=6,
        )
        if resp.status_code != 200:
            return None
        candidates = resp.json().get("candidates") or []
        parts = candidates[0].get("content", {}).get("parts") or [] if candidates else []
        text = "".join(p.get("text", "") for p in parts).strip()
        text = re.sub(r"[*_`<>]", "", text)
        return _clean_teaser(text, 200) if len(text) >= 12 else None
    except Exception:
        return None


def generate_product_post_copy(product_data: dict, style: str = "sales") -> str:
    """Build a polished, high-converting Uzbek copywriting post (Telegram HTML, <= 1020 chars)."""
    style = (style or "sales").strip().lower()
    if style not in VALID_STYLES:
        style = "sales"

    metrics = _extract_product_metrics(product_data)
    if not metrics:
        return ""

    name_raw = str(product_data.get("name") or "Mahsulot").strip()
    emoji = _escape(product_data.get("emoji") or "🛍")
    name = _escape(name_raw)
    category = str(product_data.get("category") or "").strip().lower()
    cat_copy = CATEGORY_COPY.get(category, DEFAULT_CATEGORY_COPY)
    seed = f"{product_data.get('id') or name_raw}:{style}"

    teaser = _clean_teaser(product_data.get("description") or "")
    ai_pitch = _optional_ai_pitch(product_data, metrics, style)
    benefit_line = ai_pitch or _pick(cat_copy["benefits"], seed)

    min_price = metrics["min_price"]
    max_price = metrics["max_price"]
    discount = metrics["best_discount"]
    old_price = metrics["best_old_price"]
    savings = metrics["best_savings"]
    sizes = metrics["sizes"]
    colors = metrics["colors"]
    total_stock = metrics["total_stock"]

    if min_price == max_price:
        if old_price and old_price > min_price:
            price_html = f"<b>{_fmt_money(min_price)}</b>  <s>{_fmt_money(old_price)}</s>"
        else:
            price_html = f"<b>{_fmt_money(min_price)}</b>"
    else:
        price_html = f"<b>{_fmt_money(min_price)} – {_fmt_money(max_price)}</b>"

    brand = str(product_data.get("seller_name") or product_data.get("store_name") or "Mahliyo").strip()
    city = str(product_data.get("city") or "Toshkent").strip()
    delivery_note = str(product_data.get("delivery_note") or "1 kunda yetkazish").strip()
    phone = str(product_data.get("phone") or "").strip()

    cat_slug = re.sub(r"[^a-zA-Z0-9_]", "", category.replace("-", "_"))
    hashtags = []
    if cat_slug:
        hashtags.append(f"#{cat_slug}")
    for tag in cat_copy.get("tags", []):
        if tag not in hashtags:
            hashtags.append(tag)
    if discount >= 5 and "#chegirma" not in hashtags:
        hashtags.append("#chegirma")
    tags_line = " ".join(hashtags[:3])

    if total_stock <= 0:
        stock_line = "🕒 <b>Buyurtma asosida tayyorlanadi</b>"
    elif total_stock <= 5:
        stock_line = f"⏳ <b>Shoshiling — omborda atigi {total_stock} dona qoldi!</b>"
    else:
        stock_line = f"✅ <b>Sotuvda bor</b> ({total_stock} dona)"

    # ---------- STYLE 1: MINIMAL ----------
    if style == "minimal":
        badge = f"🔥 <b>-{discount}% CHEGIRMA</b>" if discount >= 5 else "⚡ <b>YANGI KELDI</b>"
        lines = [f"{badge} — {emoji} <b>{name}</b>"]
        if teaser:
            lines.extend(["", f"<i>{_escape(teaser)}</i>"])
        elif benefit_line:
            lines.extend(["", f"<i>{_escape(benefit_line)}</i>"])
        lines.append("")
        pct_tag = f" <b>(-{discount}%)</b>" if discount >= 5 else ""
        lines.append(f"💰 {price_html}{pct_tag}")
        spec_parts = []
        if sizes:
            spec_parts.append(f"📏 {_escape(' · '.join(sizes[:6]))}")
        if colors:
            spec_parts.append(f"🎨 {_escape(', '.join(colors[:5]))}")
        if spec_parts:
            lines.append("  |  ".join(spec_parts))
        lines.append(stock_line)
        lines.extend([
            "",
            f"🚚 {_escape(delivery_note)} · 💵 Naqd to'lov",
            f"🏪 <b>{_escape(brand)}</b>{f'  ·  {tags_line}' if tags_line else ''}",
        ])
        return "\n".join(lines)[:1020]

    # ---------- STYLE 2: PREMIUM ----------
    if style == "premium":
        if discount >= 5:
            header = f"💎 <b>MAXSUS TAKLIF · -{discount}% CHEGIRMA</b>"
        else:
            header = f"✨ <b>{_pick(cat_copy['premium_hooks'], seed)}</b>"
        lines = [header, "", f"{emoji} <b>{name}</b>", ""]
        story_parts = []
        if teaser:
            story_parts.append(_escape(teaser))
        if benefit_line and benefit_line.lower() not in (teaser or "").lower():
            story_parts.append(_escape(benefit_line))
        if story_parts:
            lines.append(f"<blockquote>{' '.join(story_parts)}</blockquote>")
            lines.append("")
        lines.append(f"▫️ <b>Narxi:</b> {price_html}")
        if discount >= 5 and savings > 0:
            lines.append(f"▫️ <b>Tejamkorlik:</b> {_fmt_money(savings)} foyda")
        if sizes:
            lines.append(f"▫️ <b>Variantlar:</b> {_escape(' · '.join(sizes[:8]))}")
        if colors:
            lines.append(f"▫️ <b>Ranglar:</b> {_escape(', '.join(colors[:6]))}")
        lines.append(f"▫️ {stock_line}")
        lines.extend([
            "",
            f"🚚 {_escape(city)} · {_escape(delivery_note)} · 💵 Qabulda naqd",
            f"🏪 <b>{_escape(brand)}</b>{f' · 📞 {_escape(phone)}' if phone else ''}",
            tags_line,
            "",
            f"👇 <i>{_pick(PREMIUM_CTAS, seed)}</i>",
        ])
        return "\n".join(ln for ln in lines if ln is not None)[:1020]

    # ---------- STYLE 3: SALES (DEFAULT — HIGH CONVERSION AIDA) ----------
    if discount >= 10 and savings > 0:
        header = f"🔥 <b>SUPER CHEGIRMA -{discount}% · {_fmt_money(savings)} TEJANG!</b>"
    elif discount >= 5:
        header = f"🔥 <b>YANGI MAHSULOT · -{discount}% CHEGIRMA</b>"
    elif 0 < total_stock <= 5:
        header = f"⏳ <b>SHOSHILING · OXIRGI {total_stock} DONA QOLDI!</b>"
    else:
        header = f"✨ <b>{_pick(cat_copy['hooks'], seed)}</b>"

    lines = [header, "", f"{emoji} <b>{name}</b>"]
    if teaser:
        lines.append(f"<blockquote>{_escape(teaser)}</blockquote>")
    if benefit_line and benefit_line.lower() not in (teaser or "").lower():
        lines.append(f"<i>{_escape(benefit_line)}</i>")

    lines.extend([
        "",
        "━━━━━━━━━━━━━━━",
        f"💰 <b>Narxi:</b> {price_html}",
    ])
    if discount >= 5 and savings > 0:
        lines.append(f"🎁 <b>Foydangiz:</b> {_fmt_money(savings)} chegirma")
    if sizes:
        lines.append(f"📏 <b>Variantlar:</b> {_escape(' · '.join(sizes[:8]))}")
    if colors:
        lines.append(f"🎨 <b>Ranglar:</b> {_escape(', '.join(colors[:6]))}")
    lines.append("━━━━━━━━━━━━━━━")

    lines.extend([
        "",
        stock_line,
        f"🚚 {_escape(city)} · {_escape(delivery_note)}",
        "💵 To'lov: qo'lingizga olganda naqd pulda",
        "",
        f"🏪 <b>{_escape(brand)}</b>{f' · 📞 {_escape(phone)}' if phone else ''}",
        tags_line,
        "",
        f"👇 <i>{_pick(SALES_CTAS, seed)}</i>",
    ])

    return "\n".join(lines)[:1020]
