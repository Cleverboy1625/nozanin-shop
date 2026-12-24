/**
 * Category-specific product attribute schemas.
 * Used by Mini App Product Editor, Telegram Bot /newproduct wizard, Product Detail specs,
 * and category-tailored copywriting post templates.
 */

export interface CategoryAttrField {
  key: string;
  label: string;
  placeholder: string;
  icon: string;
}

export interface CategorySchema {
  slug: string;
  variantLabelTitle: string;
  variantPlaceholder: string;
  namePlaceholder: string;
  descPlaceholder: string;
  defaultEmoji: string;
  fields: CategoryAttrField[];
}

export const CATEGORY_SCHEMAS: Record<string, CategorySchema> = {
  kiyim: {
    slug: "kiyim",
    variantLabelTitle: "O‘lcham",
    variantPlaceholder: "S / M / L / XL",
    namePlaceholder: "Masalan: Ipak ko‘ylak yoki Sport xudi",
    descPlaceholder: "Mato sifati, bichimi va kiyish qulayligi haqida yozing...",
    defaultEmoji: "👗",
    fields: [
      { key: "brend", label: "Brend", placeholder: "Masalan: Sado, Zara, Mahalliy", icon: "🏷️" },
      { key: "mato", label: "Asosiy mato", placeholder: "Masalan: 100% paxta, ipak, trikotaj", icon: "🧵" },
      { key: "mavsum", label: "Mavsum", placeholder: "Bahor-yoz / Kuz-qish / Barcha mavsum", icon: "🌤️" },
      { key: "jins", label: "Kimlar uchun", placeholder: "Ayollar / Erkaklar / Uniseks", icon: "👤" },
      { key: "bichim", label: "Bichim (fason)", placeholder: "Oversize / Klassik / Erkin", icon: "📐" },
    ],
  },
  parfyum: {
    slug: "parfyum",
    variantLabelTitle: "Hajm (ml)",
    variantPlaceholder: "50 ml / 100 ml",
    namePlaceholder: "Masalan: Atirgul Elixir EDP 50 ml",
    descPlaceholder: "Ifor xarakteri, qaysi holatlar uchun mosligi haqida yozing...",
    defaultEmoji: "✨",
    fields: [
      { key: "brend", label: "Brend", placeholder: "Masalan: Chanel, Dior, Lattafa", icon: "🏷️" },
      { key: "turi", label: "Konsentratsiya", placeholder: "EDP / EDT / Extrait de Parfum", icon: "💧" },
      { key: "notalar", label: "Asosiy notalar", placeholder: "Atirgul, vanil, mushk, bergamot", icon: "🌸" },
      { key: "chidamlilik", label: "Chidamliligi", placeholder: "8–12 soat / 24 soatgacha", icon: "⏳" },
      { key: "davlat", label: "Ishlab chiqarilgan davlat", placeholder: "Fransiya / BAA / Turkiya", icon: "🌍" },
    ],
  },
  poyabzal: {
    slug: "poyabzal",
    variantLabelTitle: "O‘lcham",
    variantPlaceholder: "37 / 38 / 41 / 42",
    namePlaceholder: "Masalan: Cloud Runner oq krossovka",
    descPlaceholder: "Qolipi, yengilligi va yurishdagi qulayligi haqida yozing...",
    defaultEmoji: "👟",
    fields: [
      { key: "brend", label: "Brend", placeholder: "Masalan: Nike, Adidas, Sado", icon: "🏷️" },
      { key: "material", label: "Ustki material", placeholder: "Tabiiy charm / Zamsh / Nafas oluvchi to‘r", icon: "🧵" },
      { key: "taglik", label: "Taglik turi", placeholder: "Yengil EVA / Kauchuk / Ortopedik", icon: "🦶" },
      { key: "mavsum", label: "Mavsum", placeholder: "Bahor-kuz / Yozgi / Qishki", icon: "🌤️" },
      { key: "jins", label: "Kimlar uchun", placeholder: "Ayollar / Erkaklar / Uniseks", icon: "👤" },
    ],
  },
  aksessuar: {
    slug: "aksessuar",
    variantLabelTitle: "Variant / O‘lcham",
    variantPlaceholder: "Standart / Katta",
    namePlaceholder: "Masalan: Klassik charm sumka",
    descPlaceholder: "Dizayni, bo‘limlari va kundalik foydalanish qulayligi...",
    defaultEmoji: "👜",
    fields: [
      { key: "brend", label: "Brend", placeholder: "Masalan: Guess, Coach, Mahalliy", icon: "🏷️" },
      { key: "material", label: "Material", placeholder: "Eko-charm / Tabiiy charm / Kumush 925", icon: "💎" },
      { key: "olcham", label: "O‘lchamlari", placeholder: "Masalan: 24×18×9 sm", icon: "📏" },
      { key: "komplekt", label: "To‘plam (komplekt)", placeholder: "Sovg‘a qutisi, kamar, g‘ilof", icon: "🎁" },
    ],
  },
  kosmetika: {
    slug: "kosmetika",
    variantLabelTitle: "Hajm / Rang",
    variantPlaceholder: "30 ml / 01 Nude",
    namePlaceholder: "Masalan: Namlantiruvchi gialuron zardob",
    descPlaceholder: "Qo‘llash tartibi va teriga beradigan natijasi haqida yozing...",
    defaultEmoji: "💄",
    fields: [
      { key: "brend", label: "Brend", placeholder: "Masalan: COSRX, L'Oréal, Laneige", icon: "🏷️" },
      { key: "teri_turi", label: "Teri turi", placeholder: "Barcha turlar / Quruq / Yog‘li / Nozik", icon: "✨" },
      { key: "tarkib", label: "Asosiy tarkib", placeholder: "Gialuron kislotasi, vitamin C, kollagen", icon: "🧪" },
      { key: "davlat", label: "Ishlab chiqarilgan davlat", placeholder: "Janubiy Koreya / Fransiya", icon: "🌍" },
      { key: "muddat", label: "Yaroqlilik muddati", placeholder: "24 oy / 2028-yilgacha", icon: "📅" },
    ],
  },
  uy: {
    slug: "uy",
    variantLabelTitle: "O‘lcham / To‘plam",
    variantPlaceholder: "1 dona / 6 talik",
    namePlaceholder: "Masalan: Aromatik sham va keramika vaza",
    descPlaceholder: "Uy interyeridagi ko‘rinishi va amaliy foydasi haqida yozing...",
    defaultEmoji: "🏡",
    fields: [
      { key: "material", label: "Material", placeholder: "Keramika / Tabiiy yog‘och / Paxta", icon: "🪵" },
      { key: "olcham", label: "O‘lchamlari", placeholder: "Masalan: 30×20 sm", icon: "📏" },
      { key: "ishlab_chiqaruvchi", label: "Ishlab chiqaruvchi", placeholder: "Turkiya / O‘zbekiston / Xitoy", icon: "🏭" },
      { key: "kafolat", label: "Kafolat", placeholder: "6 oy / 1 yil", icon: "🛡️" },
    ],
  },
};

export const DEFAULT_CATEGORY_SCHEMA: CategorySchema = {
  slug: "boshqa",
  variantLabelTitle: "Variant / O‘lcham",
  variantPlaceholder: "Standart",
  namePlaceholder: "Mahsulot nomini kiriting",
  descPlaceholder: "Mahsulot afzalliklari va xususiyatlari haqida yozing...",
  defaultEmoji: "🛍️",
  fields: [
    { key: "brend", label: "Brend", placeholder: "Brend nomi", icon: "🏷️" },
    { key: "material", label: "Material / Tarkib", placeholder: "Asosiy material", icon: "🧵" },
    { key: "davlat", label: "Ishlab chiqarilgan davlat", placeholder: "O‘zbekiston / Turkiya / ...", icon: "🌍" },
    { key: "kafolat", label: "Kafolat", placeholder: "Masalan: 6 oy", icon: "🛡️" },
  ],
};

export function getCategorySchema(slug: string | null | undefined): CategorySchema {
  const key = String(slug || "").trim().toLowerCase();
  return CATEGORY_SCHEMAS[key] || DEFAULT_CATEGORY_SCHEMA;
}

export function parseAttributesJson(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const val = String(v ?? "").trim();
      if (k && val) out[k] = val;
    }
    return out;
  } catch {
    return {};
  }
}

export function formatAttributesLines(category: string, attrs: Record<string, string>): Array<{ icon: string; label: string; value: string }> {
  const schema = getCategorySchema(category);
  const byKey = new Map(schema.fields.map((f) => [f.key, f]));
  const lines: Array<{ icon: string; label: string; value: string }> = [];
  for (const field of schema.fields) {
    const val = (attrs[field.key] || "").trim();
    if (val) lines.push({ icon: field.icon, label: field.label, value: val });
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (!byKey.has(k) && v.trim()) {
      lines.push({ icon: "•", label: k, value: v.trim() });
    }
  }
  return lines;
}
