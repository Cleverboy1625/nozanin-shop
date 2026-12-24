/**
 * Professional Uzbek e-commerce copywriting generator (modern Uzbek Latin alphabet).
 * Supports 3 styles: sales (AIDA high-conversion), premium (boutique), minimal (ultra-crisp),
 * with dynamic category-specific specification blocks & smart badges (#arzonlashdi, ORIGINAL).
 */

import { formatAttributesLines, getCategorySchema } from "./category-schemas";

export const VALID_POST_STYLES = new Set(["sales", "premium", "minimal"] as const);
export type PostStyle = "sales" | "premium" | "minimal";

export const COLOR_LABELS: Record<string, string> = {
  "#ffffff": "Oq",
  "#000000": "Qora",
  "#2563eb": "Ko‘k",
  "#ef4444": "Qizil",
  "#16a34a": "Yashil",
  "#eab308": "Sariq",
  "#ec4899": "Pushti",
  "#7000ff": "Binafsha",
  "#92400e": "Jigarrang",
  "#6b7280": "Kulrang",
};

interface CategoryCopy {
  hooks: string[];
  premiumHooks: string[];
  benefits: string[];
  tags: string[];
  specTitle: string;
}

const CATEGORY_COPY: Record<string, CategoryCopy> = {
  kiyim: {
    hooks: [
      "OBRAZINGIZGA NAFIS URG‘U — YANGI KOLLEKSIYA",
      "HAR KUNGI ZAMONAVIY USLUB — YANGI KELDI",
      "NAFISLIK VA QULAYLIK BIR JOYDA",
    ],
    premiumHooks: [
      "YANGI MAVSUM · NAFIS KOLLEKSIYA",
      "BUTIK TANLOVI · ZAMONAVIY OBRAZ",
    ],
    benefits: [
      "Qulay bichim, sifatli mato va har qanday uchrashuvda ishonchli ko‘rinish.",
      "Kundalik hamda bayramona obrazingizni bir zumda boyitadigan tanlov.",
      "Tanaga yoqimli mato va zamonaviy fason — o‘zingizni erkin his qiling.",
    ],
    tags: ["#kiyim", "#yangi_kolleksiya"],
    specTitle: "Kiyim xususiyatlari",
  },
  parfyum: {
    hooks: [
      "UNUTILMAS IFOR — E’TIBOR MARKAZIDA BO‘LING",
      "O‘ZIGA XOS NOZIK IFOR — YANGI KELDI",
      "KUN BO‘YI SAQLANADIGAN NAFIS ATIR",
    ],
    premiumHooks: [
      "UNUTILMAS IFOR · YANGI KOLLEKSIYA",
      "ATIR SAN’ATI · O‘ZINGIZGA XOS IZ",
    ],
    benefits: [
      "Birinchi soniyadanoq rom etuvchi ifor — kun bo‘yi nafis iz qoldiradi.",
      "O‘zingiz yoki yaqiningiz uchun unutilmas va didli sovg‘a tanlovi.",
      "Yengil, jozibali va barqaror nota — har bir uchrashuvga mos.",
    ],
    tags: ["#parfyum", "#atir"],
    specTitle: "Ifor piramidasi va tarkibi",
  },
  aksessuar: {
    hooks: [
      "STILINGIZNI TO‘LDIRUVCHI MUKAMMAL DETAL",
      "OBRAZINGIZGA YORQIN AKSENT — YANGI KELDI",
    ],
    premiumHooks: ["DIDLI DETALLAR · YANGI KOLLEKSIYA"],
    benefits: [
      "Kichik detal — katta taassurot. Har qanday kiyim bilan uyg‘unlashadi.",
      "Sifatli ishlov va zamonaviy dizayn — har kuni zavq bilan taqasiz.",
    ],
    tags: ["#aksessuar", "#uslub"],
    specTitle: "Aksessuar tafsilotlari",
  },
  poyabzal: {
    hooks: [
      "HAR BIR QADAMDA QULAYLIK VA ZAMONAVIYLIK",
      "YENGIL VA CHIDAMLI YANGI MODEL",
    ],
    premiumHooks: ["QULAYLIK VA DID · YANGI MODEL"],
    benefits: [
      "Uzoq yurishda ham charchatmaydigan qulay qolip va zamonaviy ko‘rinish.",
      "Sifatli taglik va nafis dizayn — har kungi faol hayot uchun ideal.",
    ],
    tags: ["#poyabzal", "#qulaylik"],
    specTitle: "Poyabzal xususiyatlari",
  },
  kosmetika: {
    hooks: [
      "TABIIY GO‘ZALLIK VA PARVARISH SIRI",
      "TERINGIZ UCHUN NAFIS PARVARISH — YANGI KELDI",
    ],
    premiumHooks: ["GO‘ZALLIK MAROSIMI · YANGI KELDI"],
    benefits: [
      "Yengil tekstura va ko‘zga ko‘rinarli natija — kundalik parvarishingiz uchun.",
      "O‘zingizga g‘amxo‘rlik qilishning eng yoqimli va samarali usuli.",
    ],
    tags: ["#kosmetika", "#parvarish"],
    specTitle: "Parvarish tafsilotlari",
  },
  uy: {
    hooks: [
      "UYINGIZGA SHINAMLIK VA QULAYLIK",
      "HAR KUNGI RO‘ZG‘ORDA ENG KERAKLI TANLOV",
    ],
    premiumHooks: ["SHINAM UY · YANGI TANLOV"],
    benefits: [
      "Sifatli material va foydali dizayn — uyingizni yanada shinam qiladi.",
      "Kundalik ishlaringizni yengillashtiradigan amaliy va chiroyli yechim.",
    ],
    tags: ["#uy_uchun", "#shinamlik"],
    specTitle: "Mahsulot ko‘rsatkichlari",
  },
};

const DEFAULT_COPY: CategoryCopy = {
  hooks: [
    "YANGI KELGAN HIT MAHSULOT",
    "XARIDORLAR TANLOVI — YANGI KELDI",
    "SIFATLI VA HAMYONBOP YANGI TAKLIF",
  ],
  premiumHooks: [
    "MAXSUS TANLOV · YANGI KELDI",
    "SIFAT VA DID · YANGI KOLLEKSIYA",
  ],
  benefits: [
    "Yuqori sifat, chiroyli dizayn va kundalik foydalanish uchun qulay tanlov.",
    "O‘zingiz va yaqinlaringiz uchun munosib hamda foydali xarid.",
  ],
  tags: ["#yangi_mahsulot"],
  specTitle: "Asosiy xususiyatlar",
};

const SALES_CTAS = [
  "Yoqdimi? Tugab qolmasidan hoziroq buyurtma bering!",
  "Bir necha soniyada buyurtma bering — kuryer eshigingizgacha yetkazadi!",
  "Tanlang va rasmiylashtiring — to‘lov mahsulot qo‘lingizga yetganda!",
];

const PREMIUM_CTAS = [
  "Batafsil ko‘rish va buyurtma berish uchun pastdagi tugmani bosing",
  "O‘zingizga mos variantni tanlash uchun do‘konni oching",
];

export interface ProductSnapshotVariant {
  label: string;
  color: string | null;
  price: number;
  old_price?: number | null;
  stock_qty: number;
}

export interface ProductSnapshot {
  id?: string | null;
  name: string;
  category: string;
  emoji: string;
  description: string;
  image_url: string | null;
  store_name: string;
  seller_name: string | null;
  bot_username: string;
  city: string;
  delivery_note: string;
  phone: string;
  post_style: PostStyle;
  chat_ids: string[];
  is_original?: boolean;
  is_cheapest_in_category?: boolean;
  attributes?: Record<string, string>;
  variants: ProductSnapshotVariant[];
}

export function formatMoney(n: number): string {
  return `${Math.round(n).toLocaleString("en-US").replace(/,/g, " ")} so‘m`;
}

export function escapeTgHtml(val: string): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pick(items: string[], seed: string): string {
  if (!items.length) return "";
  return items[hashSeed(seed) % items.length];
}

function cleanTeaser(text: string, maxLen = 200): string {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 1).replace(/[ ,;:-]+$/, "") + "…";
}

export function generateProductPostCopy(product: ProductSnapshot, styleOverride?: string): string {
  const style: PostStyle =
    styleOverride === "premium" || styleOverride === "minimal" || styleOverride === "sales"
      ? styleOverride
      : product.post_style || "sales";

  const variants = product.variants || [];
  const prices = variants.map((v) => Number(v.price || 0)).filter((p) => p > 0);
  if (!prices.length) return "";

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  let bestDiscount = 0;
  let bestOldPrice: number | null = null;
  let bestSavings = 0;

  for (const v of variants) {
    const p = Number(v.price || 0);
    const op = Number(v.old_price || 0);
    if (p > 0 && op > p) {
      const pct = Math.round(((op - p) * 100) / op);
      const savings = op - p;
      if (pct > bestDiscount || (pct === bestDiscount && savings > bestSavings)) {
        bestDiscount = pct;
        bestOldPrice = op;
        bestSavings = savings;
      }
    }
  }

  const sizes: string[] = [];
  const colors: string[] = [];
  for (const v of variants) {
    const lbl = String(v.label || "").trim();
    if (lbl && !sizes.includes(lbl)) sizes.push(lbl);
    const rawC = String(v.color || "").trim();
    if (rawC) {
      const pretty = COLOR_LABELS[rawC.toLowerCase()] || rawC;
      if (!colors.includes(pretty)) colors.push(pretty);
    }
  }
  const totalStock = variants.reduce((sum, v) => sum + Number(v.stock_qty || 0), 0);

  const emoji = escapeTgHtml(product.emoji || "🛍");
  const name = escapeTgHtml(product.name || "Mahsulot");
  const category = String(product.category || "").trim().toLowerCase();
  const catCopy = CATEGORY_COPY[category] || DEFAULT_COPY;
  const catSchema = getCategorySchema(category);
  const seed = `${product.id || product.name}:${style}`;
  const teaser = cleanTeaser(product.description || "");
  const benefitLine = pick(catCopy.benefits, seed);
  const attrLines = formatAttributesLines(category, product.attributes || {}).slice(0, 4);

  let priceHtml: string;
  if (minPrice === maxPrice) {
    priceHtml =
      bestOldPrice && bestOldPrice > minPrice
        ? `<b>${formatMoney(minPrice)}</b>  <s>${formatMoney(bestOldPrice)}</s>`
        : `<b>${formatMoney(minPrice)}</b>`;
  } else {
    priceHtml = `<b>${formatMoney(minPrice)} – ${formatMoney(maxPrice)}</b>`;
  }

  const brand = (product.seller_name || product.store_name || "Saroy Savdo").trim();
  const city = (product.city || "Toshkent").trim();
  const deliveryNote = (product.delivery_note || "1 kunda yetkazish").trim();
  const phone = (product.phone || "").trim();

  const catSlug = category.replace(/-/g, "_").replace(/[^a-zA-Z0-9_]/g, "");
  const tags: string[] = [];
  if (catSlug) tags.push(`#${catSlug}`);
  for (const t of catCopy.tags) {
    if (!tags.includes(t)) tags.push(t);
  }
  if ((bestDiscount >= 5 || product.is_cheapest_in_category) && !tags.includes("#arzonlashdi")) {
    tags.push("#arzonlashdi");
  }
  const tagsLine = tags.slice(0, 4).join(" ");

  const origTag = product.is_original ? " · ✅ <b>ORIGINAL</b>" : "";
  const stockLine =
    totalStock <= 0
      ? "🕒 <b>Buyurtma asosida tayyorlanadi</b>"
      : totalStock <= 5
        ? `⏳ <b>Shoshiling — omborda atigi ${totalStock} dona qoldi!</b>`
        : `✅ <b>Sotuvda bor</b> (${totalStock} dona)`;

  if (style === "minimal") {
    const badge =
      bestDiscount >= 5
        ? `🔥 <b>-${bestDiscount}% CHEGIRMA</b>`
        : product.is_cheapest_in_category
          ? "💸 <b>ARZONLASHDI</b>"
          : "⚡ <b>YANGI KELDI</b>";
    const lines = [`${badge} — ${emoji} <b>${name}</b>${origTag}`];
    if (teaser) lines.push("", `<i>${escapeTgHtml(teaser)}</i>`);
    else if (benefitLine) lines.push("", `<i>${escapeTgHtml(benefitLine)}</i>`);
    lines.push("");
    const pctTag = bestDiscount >= 5 ? ` <b>(-${bestDiscount}%)</b>` : "";
    lines.push(`💰 ${priceHtml}${pctTag}`);
    if (attrLines.length) {
      lines.push(attrLines.slice(0, 2).map((a) => `${a.icon} ${escapeTgHtml(a.label)}: <b>${escapeTgHtml(a.value)}</b>`).join("  |  "));
    }
    const specParts: string[] = [];
    if (sizes.length) specParts.push(`📏 ${escapeTgHtml(catSchema.variantLabelTitle)}: ${escapeTgHtml(sizes.slice(0, 6).join(" · "))}`);
    if (colors.length) specParts.push(`🎨 ${escapeTgHtml(colors.slice(0, 5).join(", "))}`);
    if (specParts.length) lines.push(specParts.join("  |  "));
    lines.push(stockLine, "", `🚚 ${escapeTgHtml(deliveryNote)} · 💵 Olganda to‘lov`);
    lines.push(`🏪 <b>${escapeTgHtml(brand)}</b>${tagsLine ? `  ·  ${tagsLine}` : ""}`);
    return lines.join("\n").slice(0, 1020);
  }

  if (style === "premium") {
    const header =
      bestDiscount >= 5
        ? `💎 <b>MAXSUS TAKLIF · -${bestDiscount}% CHEGIRMA</b>`
        : `✨ <b>${pick(catCopy.premiumHooks, seed)}</b>`;
    const lines = [header, "", `${emoji} <b>${name}</b>${origTag}`, ""];
    const story: string[] = [];
    if (teaser) story.push(escapeTgHtml(teaser));
    if (benefitLine && !teaser.toLowerCase().includes(benefitLine.toLowerCase())) {
      story.push(escapeTgHtml(benefitLine));
    }
    if (story.length) lines.push(`<blockquote>${story.join(" ")}</blockquote>`, "");
    lines.push(`▫️ <b>Narxi:</b> ${priceHtml}`);
    if (bestDiscount >= 5 && bestSavings > 0) {
      lines.push(`▫️ <b>Tejamkorlik:</b> ${formatMoney(bestSavings)} foyda`);
    }
    for (const a of attrLines) {
      lines.push(`${a.icon} <b>${escapeTgHtml(a.label)}:</b> ${escapeTgHtml(a.value)}`);
    }
    if (sizes.length) lines.push(`▫️ <b>${escapeTgHtml(catSchema.variantLabelTitle)}:</b> ${escapeTgHtml(sizes.slice(0, 8).join(" · "))}`);
    if (colors.length) lines.push(`▫️ <b>Ranglar:</b> ${escapeTgHtml(colors.slice(0, 6).join(", "))}`);
    lines.push(
      `▫️ ${stockLine}`,
      "",
      `🚚 ${escapeTgHtml(city)} · ${escapeTgHtml(deliveryNote)} · 💵 Qabulda to‘lov`,
      `🏪 <b>${escapeTgHtml(brand)}</b>${phone ? ` · 📞 ${escapeTgHtml(phone)}` : ""}`,
      tagsLine,
      "",
      `👇 <i>${pick(PREMIUM_CTAS, seed)}</i>`,
    );
    return lines.join("\n").slice(0, 1020);
  }

  // Default: sales (high-conversion AIDA tailored to category)
  let header: string;
  if (bestDiscount >= 10 && bestSavings > 0) {
    header = `🔥 <b>SUPER CHEGIRMA -${bestDiscount}% · ${formatMoney(bestSavings)} TEJANG!</b>`;
  } else if (bestDiscount >= 5) {
    header = `🔥 <b>YANGI MAHSULOT · -${bestDiscount}% CHEGIRMA</b>`;
  } else if (product.is_cheapest_in_category) {
    header = `💸 <b>ENG HAMYONBOP NARX · #ARZONLASHDI</b>`;
  } else if (totalStock > 0 && totalStock <= 5) {
    header = `⏳ <b>SHOSHILING · OXIRGI ${totalStock} DONA QOLDI!</b>`;
  } else {
    header = `✨ <b>${pick(catCopy.hooks, seed)}</b>`;
  }

  const lines = [header, "", `${emoji} <b>${name}</b>${origTag}`];
  if (teaser) lines.push(`<blockquote>${escapeTgHtml(teaser)}</blockquote>`);
  if (benefitLine && !teaser.toLowerCase().includes(benefitLine.toLowerCase())) {
    lines.push(`<i>${escapeTgHtml(benefitLine)}</i>`);
  }
  lines.push("", "━━━━━━━━━━━━━━━", `💰 <b>Narxi:</b> ${priceHtml}`);
  if (bestDiscount >= 5 && bestSavings > 0) {
    lines.push(`🎁 <b>Foydangiz:</b> ${formatMoney(bestSavings)} chegirma`);
  }
  if (attrLines.length) {
    for (const a of attrLines) {
      lines.push(`${a.icon} <b>${escapeTgHtml(a.label)}:</b> ${escapeTgHtml(a.value)}`);
    }
  }
  if (sizes.length) lines.push(`📏 <b>${escapeTgHtml(catSchema.variantLabelTitle)}:</b> ${escapeTgHtml(sizes.slice(0, 8).join(" · "))}`);
  if (colors.length) lines.push(`🎨 <b>Ranglar:</b> ${escapeTgHtml(colors.slice(0, 6).join(", "))}`);
  lines.push(
    "━━━━━━━━━━━━━━━",
    "",
    stockLine,
    `🚚 ${escapeTgHtml(city)} · ${escapeTgHtml(deliveryNote)}`,
    "💵 To‘lov: qo‘lingizga olganda naqd yoki karta orqali",
    "",
    `🏪 <b>${escapeTgHtml(brand)}</b>${phone ? ` · 📞 ${escapeTgHtml(phone)}` : ""}`,
    tagsLine,
    "",
    `👇 <i>${pick(SALES_CTAS, seed)}</i>`,
  );
  return lines.join("\n").slice(0, 1020);
}
