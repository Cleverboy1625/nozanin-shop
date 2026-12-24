import { getAdminRow, isConfiguredAdmin } from "../lib/auth";
import { getCategorySchema } from "../lib/category-schemas";
import { escapeTgHtml, formatMoney, generateProductPostCopy, type PostStyle } from "../lib/copywriting";
import {
  buildCourierCashSummary,
  getOrCreateStoreSettings,
  nowIso,
  upsertShopUser,
  type OrderRow,
} from "../lib/db-helpers";
import {
  buildDailyReport,
  buildProductSnapshot,
  getAdminTelegramIds,
  loadStoredImageBytes,
  LOW_STOCK_THRESHOLD,
  parseChatTargets,
  publishProductPost,
  resolveProductChatTargets,
  sendDailyReportToAdmins,
  sendTelegramMessage,
  tgApi,
  tgSendPhotoMultipart,
} from "../lib/telegram";
import type { AdminRow, AppEnv, ProductRow, VariantRow } from "../lib/types";
import { STATUS_LABELS } from "../routes/orders";

interface TgUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgPhotoSize {
  file_id: string;
  width?: number;
  height?: number;
  file_size?: number;
}

interface TgDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: TgPhotoSize[];
  document?: TgDocument;
}

interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

interface NewProductDraft {
  step: "photo" | "name" | "category" | "price" | "details";
  image_url: string | null;
  telegram_file_id?: string | null;
  name: string;
  category: string;
  price: number;
  old_price: number | null;
}

const STATUS_BADGES: Record<string, string> = {
  yangi: "🆕 Yangi",
  tayyor: "📦 Tayyorlanmoqda",
  yolda: "🛵 Yo‘lda",
  yetkazildi: "✅ Yetkazildi",
  bekor: "❌ Bekor qilindi",
};

export const BOT_COMMANDS = [
  { command: "start", description: "Do‘konni ochish va bosh menyu" },
  { command: "catalog", description: "Mahsulotlar katalogi / Каталог" },
  { command: "orders", description: "Buyurtmalarim / Мои заказы" },
  { command: "lang", description: "Tilni tanlash / Выбрать язык" },
  { command: "contact", description: "Aloqa / Контакты" },
  { command: "help", description: "Yordam / Помощь" },
  { command: "admin", description: "Admin/sotuvchi paneli" },
  { command: "newproduct", description: "Yangi mahsulot qo‘shish va kanalga joylash" },
  { command: "channel", description: "Sotuvchi kanali yoki guruhini ulash" },
  { command: "courier", description: "Kuryer buyurtmalari va naqd hisob" },
];

function resolveWebappUrl(env: AppEnv, originUrl: string): string {
  const configured = (env.WEBAPP_URL || "").trim().replace(/\/+$/, "");
  if (configured.startsWith("https://")) return configured;
  if (originUrl.startsWith("https://")) return originUrl.replace(/\/+$/, "");
  return "https://nozanin-shop.workers.dev";
}

function shopKeyboard(webappUrl: string, role: string | null, lang = "uz") {
  const ru = lang === "ru";
  const rows: Array<Array<Record<string, unknown>>> = [
    [{ text: ru ? "🛍 Открыть магазин" : "🛍 Do‘konni ochish", web_app: { url: webappUrl } }],
    [
      { text: ru ? "📦 Каталог" : "📦 Katalog", callback_data: "menu:catalog" },
      { text: ru ? "🧾 Мои заказы" : "🧾 Buyurtmalarim", callback_data: "menu:orders" },
    ],
    [
      { text: ru ? "📞 Контакты" : "📞 Aloqa", callback_data: "menu:contact" },
      { text: ru ? "❓ Помощь" : "❓ Yordam", callback_data: "menu:help" },
    ],
    [{ text: "🌐 Til: O‘zbek / Русский", callback_data: "menu:lang" }],
  ];
  if (role === "admin" || role === "seller") {
    rows.push([{ text: ru ? "📊 Панель управления" : "📊 Boshqaruv hisoboti", callback_data: "menu:admin" }]);
  } else if (role === "courier") {
    rows.push([{ text: ru ? "🛵 Заказы курьера" : "🛵 Kuryer buyurtmalari", callback_data: "menu:courier" }]);
  }
  return { inline_keyboard: rows };
}

function languageKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "🇺🇿 O‘zbekcha", callback_data: "lang:uz" },
        { text: "🇷🇺 Русский", callback_data: "lang:ru" },
      ],
      [{ text: "⬅️ Orqaga / Назад", callback_data: "menu:home" }],
    ],
  };
}

function adminPanelKeyboard(webappUrl: string) {
  return {
    inline_keyboard: [
      [
        { text: "➕ Yangi mahsulot", callback_data: "admin:new_product" },
        { text: "📢 Kanal / guruh", callback_data: "admin:channel" },
      ],
      [
        { text: "🔄 Yangilash", callback_data: "menu:admin" },
        { text: "⚠️ Kam qoldiqlar", callback_data: "admin:low_stock" },
      ],
      [{ text: "📨 Kunlik hisobotni yuborish", callback_data: "admin:send_report" }],
      [{ text: "🔑 Admin panelni ochish", web_app: { url: webappUrl } }],
    ],
  };
}

function newProdCancelKeyboard(skipCallback?: string) {
  const rows: Array<Array<Record<string, unknown>>> = [];
  if (skipCallback) rows.push([{ text: "⏭ O‘tkazib yuborish", callback_data: skipCallback }]);
  rows.push([{ text: "❌ Bekor qilish", callback_data: "newprod:cancel" }]);
  return { inline_keyboard: rows };
}

async function getUserRole(env: AppEnv, userId: number): Promise<string | null> {
  if (isConfiguredAdmin(env, userId)) return "admin";
  const staff = await getAdminRow(env.DB, userId);
  if (!staff || staff.is_frozen) return null;
  return staff.role;
}

async function getUserLang(env: AppEnv, userId: number): Promise<string> {
  const row = await env.DB.prepare("SELECT language FROM shop_users WHERE telegram_user_id = ?")
    .bind(userId)
    .first<{ language: string }>();
  return row?.language === "ru" ? "ru" : "uz";
}

async function getDraft(db: D1Database, userId: number): Promise<NewProductDraft | null> {
  const row = await db
    .prepare("SELECT state_json FROM bot_drafts WHERE telegram_user_id = ?")
    .bind(userId)
    .first<{ state_json: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.state_json) as NewProductDraft;
  } catch {
    return null;
  }
}

async function saveDraft(db: D1Database, userId: number, draft: NewProductDraft): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bot_drafts (telegram_user_id, state_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(telegram_user_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
    )
    .bind(userId, JSON.stringify(draft), nowIso())
    .run();
}

async function clearDraft(db: D1Database, userId: number): Promise<void> {
  await db.prepare("DELETE FROM bot_drafts WHERE telegram_user_id = ?").bind(userId).run();
}

async function welcomeText(env: AppEnv, userName?: string, lang = "uz"): Promise<string> {
  const store = await getOrCreateStoreSettings(env.DB);
  const storeName = escapeTgHtml(store.store_name);
  if (lang === "ru") {
    const greet = userName ? `Здравствуйте, <b>${escapeTgHtml(userName)}</b>!\n\n` : "";
    return `${greet}🛍 <b>${storeName}</b> — добро пожаловать в наш интернет-магазин!\n\nОткройте магазин кнопкой ниже или посмотрите каталог и свои заказы прямо в боте.`;
  }
  const greet = userName ? `Assalomu alaykum, <b>${escapeTgHtml(userName)}</b>!\n\n` : "";
  return `${greet}🛍 <b>${storeName}</b> — ${escapeTgHtml(store.tagline || "onlayn do‘konimizga xush kelibsiz!")}\n\nQuyidagi tugma orqali do‘konni oching yoki katalog va buyurtmalaringizni to‘g‘ridan-to‘g‘ri botda ko‘ring.`;
}

async function contactText(env: AppEnv, lang = "uz"): Promise<string> {
  const s = await getOrCreateStoreSettings(env.DB);
  if (lang === "ru") {
    return (
      `📞 <b>Контакты ${escapeTgHtml(s.store_name)}</b>\n\n` +
      `• Telegram: ${escapeTgHtml(s.telegram_username)}\n` +
      `• Телефон: ${escapeTgHtml(s.phone)}\n` +
      `• Адрес: ${escapeTgHtml(s.address)}\n` +
      `• Режим работы: ${escapeTgHtml(s.work_hours)}`
    );
  }
  return (
    `📞 <b>${escapeTgHtml(s.store_name)} bilan aloqa</b>\n\n` +
    `• Telegram: ${escapeTgHtml(s.telegram_username)}\n` +
    `• Telefon: ${escapeTgHtml(s.phone)}\n` +
    `• Manzil: ${escapeTgHtml(s.address)}\n` +
    `• Ish vaqti: ${escapeTgHtml(s.work_hours)}`
  );
}

function helpText(lang = "uz"): string {
  if (lang === "ru") {
    return (
      "❓ <b>Помощь и частые вопросы</b>\n\n" +
      "1. <b>Как оформить заказ?</b>\nНажмите «🛍 Открыть магазин», выберите товар и подтвердите заказ.\n\n" +
      "2. <b>Оплата и доставка:</b>\nОплата наличными при получении.\n\n" +
      "3. <b>Команды:</b>\n/start — Главное меню\n/catalog — Каталог\n/orders — Мои заказы\n/lang — Язык\n/contact — Контакты"
    );
  }
  return (
    "❓ <b>Yordam va tez-tez so‘raladigan savollar</b>\n\n" +
    "1. <b>Qanday buyurtma beraman?</b>\n«🛍 Do‘konni ochish» tugmasini bosing, mahsulot tanlang va savat orqali tasdiqlang.\n\n" +
    "2. <b>Yetkazish va to‘lov:</b>\nTo‘lov yetkazib berishda naqd pulda.\n\n" +
    "3. <b>Buyruqlar:</b>\n/start — Bosh menyu\n/catalog — Katalog\n/orders — Buyurtmalarim\n/lang — Til\n/contact — Aloqa"
  );
}

async function buildAdminSummary(env: AppEnv): Promise<string> {
  const [report, activeOrders, lowStock, prodCount, usersCount] = await Promise.all([
    buildDailyReport(env),
    env.DB.prepare("SELECT COUNT(id) AS cnt FROM orders WHERE status IN ('yangi', 'tayyor', 'yolda')").first<{
      cnt: number;
    }>(),
    env.DB.prepare("SELECT COUNT(id) AS cnt FROM variants WHERE stock_qty <= ?")
      .bind(LOW_STOCK_THRESHOLD)
      .first<{ cnt: number }>(),
    env.DB.prepare("SELECT COUNT(id) AS cnt FROM products").first<{ cnt: number }>(),
    env.DB.prepare("SELECT COUNT(id) AS cnt FROM shop_users").first<{ cnt: number }>(),
  ]);
  return (
    `📊 <b>Boshqaruv paneli — ${escapeTgHtml(report.date)}</b>\n\n` +
    `• Bugungi buyurtmalar: <b>${report.orders_count} ta</b>\n` +
    `• Bugungi tushum: <b>${formatMoney(report.revenue)}</b>\n` +
    `• Sotilgan mahsulotlar: <b>${report.items_sold} dona</b>\n` +
    `• Faol buyurtmalar: <b>${activeOrders?.cnt || 0} ta</b>\n` +
    `• Jami mahsulotlar: <b>${prodCount?.cnt || 0} ta</b>\n` +
    `• Ro‘yxatdagi mijozlar: <b>${usersCount?.cnt || 0} ta</b>\n` +
    `• Kam qolgan variantlar (≤${LOW_STOCK_THRESHOLD}): <b>${lowStock?.cnt || 0} ta</b>`
  );
}

async function channelHelpText(env: AppEnv, userId: number): Promise<string> {
  const staff = await getAdminRow(env.DB, userId);
  const store = await getOrCreateStoreSettings(env.DB);
  const targets = await resolveProductChatTargets(env, staff?.id ?? null, userId);
  return (
    "📢 <b>Kanal / guruhga avtomatik post sozlamasi</b>\n\n" +
    `• Shaxsiy kanalingiz: <code>${escapeTgHtml(staff?.channel_id || "Ulanmagan")}</code>\n` +
    `• Do‘kon umumiy kanali: <code>${escapeTgHtml(store.channel_id || "Ulanmagan")}</code>\n` +
    `• Hozir yuboriladigan manzillar: <b>${targets.length ? escapeTgHtml(targets.join(", ")) : "Yo‘q"}</b>\n\n` +
    "<b>Qanday ulash kerak?</b>\n" +
    "1. Botni kanalingiz yoki guruhingizga <b>Admin</b> qilib qo‘shing.\n" +
    "2. Yuboring: <code>/channel @kanalingiz</code> yoki <code>/channel -1001234567890</code>\n" +
    "O‘chirish: <code>/channel off</code>"
  );
}

async function sendCatalog(env: AppEnv, chatId: number, webappUrl: string, editMessageId?: number) {
  const catsRes = await env.DB.prepare(
    "SELECT name, slug, icon FROM categories WHERE active = 1 ORDER BY created_at ASC",
  ).all<{ name: string; slug: string; icon: string }>();
  const rows: Array<Array<Record<string, unknown>>> = [];
  let row: Array<Record<string, unknown>> = [];
  for (const c of catsRes.results || []) {
    row.push({ text: `${c.icon || "✨"} ${c.name}`, callback_data: `cat:${c.slug}` });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: "🛍 To‘liq do‘konni ochish", web_app: { url: webappUrl } }]);
  rows.push([{ text: "⬅️ Bosh menyu", callback_data: "menu:home" }]);

  const text = "📦 <b>Katalog</b>\n\nQaysi bo‘limdagi mahsulotlarni ko‘rmoqchisiz?";
  if (editMessageId) {
    await tgApi(env.BOT_TOKEN, "editMessageText", {
      chat_id: chatId,
      message_id: editMessageId,
      text,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: rows },
    });
  } else {
    await sendTelegramMessage(env, chatId, text, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: rows },
    });
  }
}

async function sendUserOrders(env: AppEnv, chatId: number, userId: number, webappUrl: string) {
  const res = await env.DB.prepare(
    "SELECT * FROM orders WHERE telegram_user_id = ? ORDER BY created_at DESC LIMIT 5",
  )
    .bind(userId)
    .all<OrderRow>();
  const orders = res.results || [];
  if (!orders.length) {
    const role = await getUserRole(env, userId);
    const lang = await getUserLang(env, userId);
    await sendTelegramMessage(
      env,
      chatId,
      "📭 Sizda hozircha buyurtmalar yo‘q.\nDo‘kondan mahsulot tanlab ilk buyurtmangizni bering!",
      { reply_markup: shopKeyboard(webappUrl, role, lang) },
    );
    return;
  }

  for (const order of orders) {
    const itemsRes = await env.DB.prepare("SELECT product_name, variant_label, qty FROM order_items WHERE order_id = ?")
      .bind(order.id)
      .all<{ product_name: string; variant_label: string; qty: number }>();
    const itemsLines = (itemsRes.results || [])
      .map((it) => `  • ${escapeTgHtml(it.product_name)} (${escapeTgHtml(it.variant_label)}) × ${it.qty}`)
      .join("\n");
    const badge = STATUS_BADGES[order.status] || order.status;
    const text =
      `🧾 <b>Buyurtma № ${order.id.slice(0, 8)}</b>\n` +
      `Holat: ${badge}\n` +
      `Yetkazish sanasi: ${order.delivery_date}\n` +
      `${itemsLines}\n` +
      `<b>Jami: ${formatMoney(order.total)}</b>`;
    const canCancel =
      order.status !== "bekor" &&
      order.status !== "yetkazildi" &&
      Date.now() - Date.parse(order.created_at) <= 6 * 3600 * 1000;
    await sendTelegramMessage(env, chatId, text, {
      parse_mode: "HTML",
      ...(canCancel
        ? { reply_markup: { inline_keyboard: [[{ text: "❌ Buyurtmani bekor qilish", callback_data: `cancel_order:${order.id}` }]] } }
        : {}),
    });
  }
}

async function sendCourierOrders(env: AppEnv, chatId: number, userId: number) {
  const courier = await env.DB.prepare("SELECT * FROM admins WHERE telegram_user_id = ? AND role = 'courier'")
    .bind(userId)
    .first<AdminRow>();
  if (!courier) {
    await sendTelegramMessage(env, chatId, "Bu buyruq faqat kuryerlar uchun.");
    return;
  }
  const summary = await buildCourierCashSummary(env, courier);
  const cashHeader =
    `💵 <b>Bugungi kuryer hisobi (${summary.date}):</b>\n` +
    `• Yetkazildi: <b>${summary.delivered_today_count} ta</b> — <b>${formatMoney(summary.cash_collected_today)}</b>\n` +
    `• Faol buyurtmalar: <b>${summary.active_assigned_count} ta</b> (kutilayotgan naqd: ${formatMoney(summary.cash_expected_active)})\n`;

  const ordersRes = await env.DB.prepare(
    `SELECT o.*, s.full_name AS seller_name, s.phone AS seller_phone, s.latitude AS seller_lat, s.longitude AS seller_lng
     FROM orders o LEFT JOIN admins s ON s.id = o.seller_id
     WHERE o.courier_id = ? AND o.status IN ('yangi', 'tayyor', 'yolda')`,
  )
    .bind(courier.id)
    .all<
      OrderRow & {
        seller_name: string | null;
        seller_phone: string | null;
        seller_lat: string | null;
        seller_lng: string | null;
      }
    >();
  const orders = ordersRes.results || [];
  if (!orders.length) {
    await sendTelegramMessage(env, chatId, `${cashHeader}\nSizga biriktirilgan faol buyurtma yo‘q.`, {
      parse_mode: "HTML",
    });
    return;
  }

  const maps = (lat: string | null, lng: string | null) =>
    lat && lng ? `https://maps.google.com/?q=${lat},${lng}` : "Lokatsiya kiritilmagan";

  const groups = new Map<string, typeof orders>();
  for (const o of orders) {
    const k = o.seller_id || "none";
    const arr = groups.get(k) || [];
    arr.push(o);
    groups.set(k, arr);
  }
  let idx = 0;
  for (const group of groups.values()) {
    const first = group[0];
    const prefix = idx === 0 ? `${cashHeader}\n` : "";
    idx++;
    await sendTelegramMessage(
      env,
      chatId,
      `${prefix}📦 <b>${escapeTgHtml(first.seller_name || "Sotuvchi")}</b> — ${group.length} ta buyurtma\n` +
        `📞 ${escapeTgHtml(first.seller_phone || "-")}\n` +
        `📍 ${maps(first.seller_lat, first.seller_lng)}`,
      { parse_mode: "HTML" },
    );
    for (const order of group) {
      await sendTelegramMessage(
        env,
        chatId,
        `№ ${order.id.slice(0, 8)}\n${escapeTgHtml(order.customer_name)} · ${escapeTgHtml(order.customer_phone)}\n📍 ${maps(order.delivery_latitude, order.delivery_longitude)}`,
        {
          parse_mode: "HTML",
          ...(order.status !== "yolda"
            ? { reply_markup: { inline_keyboard: [[{ text: "📦 Mahsulotlarni oldim", callback_data: `pickup:${order.id}` }]] } }
            : {}),
        },
      );
    }
  }
}

const D1_MAX_IMAGE_BYTES = 900_000;

async function downloadTelegramPhotoToStorage(
  env: AppEnv,
  candidates: Array<{ file_id: string; file_size?: number }>,
): Promise<{ imageUrl: string; fileId: string } | null> {
  if (!env.BOT_TOKEN || !candidates.length) return null;

  // Prefer the largest variant that safely fits D1 (or any size when R2 is enabled), falling back to smaller sizes
  const ordered = env.IMAGES
    ? [...candidates].reverse()
    : [
        ...candidates.filter((c) => !c.file_size || c.file_size <= D1_MAX_IMAGE_BYTES).reverse(),
        ...candidates.filter((c) => c.file_size && c.file_size > D1_MAX_IMAGE_BYTES).reverse(),
      ];

  for (const cand of ordered) {
    try {
      const info = await tgApi(env.BOT_TOKEN, "getFile", { file_id: cand.file_id });
      const filePath = (info.result as { file_path?: string } | undefined)?.file_path;
      if (!info.ok || !filePath) continue;

      const resp = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`);
      if (!resp.ok) continue;

      const bytes = await resp.arrayBuffer();
      if (!bytes.byteLength) continue;
      if (!env.IMAGES && bytes.byteLength > D1_MAX_IMAGE_BYTES) {
        // Try next smaller photo resolution so D1 never fails with SQLITE_TOOBIG
        continue;
      }

      const extMatch = filePath.match(/\.(jpg|jpeg|png|webp|gif)$/i);
      const ext = extMatch ? extMatch[0].toLowerCase() : ".jpg";
      const filename = `${crypto.randomUUID().replace(/-/g, "")}${ext}`;
      const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";

      if (env.IMAGES) {
        await env.IMAGES.put(filename, bytes, {
          httpMetadata: { contentType: mime, cacheControl: "public, max-age=31536000, immutable" },
        });
      } else {
        await env.DB.prepare(
          "INSERT OR REPLACE INTO uploaded_images (filename, content_type, data) VALUES (?, ?, ?)",
        )
          .bind(filename, mime, new Uint8Array(bytes))
          .run();
      }
      return { imageUrl: `/product-images/${filename}`, fileId: cand.file_id };
    } catch (err) {
      console.error("Bot photo store attempt failed:", err instanceof Error ? err.message : String(err));
      continue;
    }
  }
  return null;
}

function parseDetailsInput(rawText: string, price: number, oldPrice: number | null) {
  const text = (rawText || "").trim();
  if (!text) {
    return {
      variants: [{ label: "Standart", color: null, price, old_price: oldPrice, stock_qty: 10 }],
      description: "",
    };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0];
  const rest = lines.slice(1).join("\n").trim();
  if (first.includes("|")) {
    const parts = first.split("|").map((p) => p.trim());
    const sizes = parts[0].split(",").map((s) => s.trim()).filter(Boolean);
    const colors = parts[1] ? parts[1].split(",").map((c) => c.trim()).filter(Boolean) : [null];
    const stockDigits = parts[2] ? parts[2].replace(/[^\d]/g, "") : "";
    const stockQty = stockDigits ? Math.max(0, Number.parseInt(stockDigits, 10)) : 10;
    const variants: Array<{ label: string; color: string | null; price: number; old_price: number | null; stock_qty: number }> = [];
    for (const sz of (sizes.length ? sizes : ["Standart"]).slice(0, 8)) {
      for (const cl of (colors.length ? colors : [null]).slice(0, 4)) {
        variants.push({ label: sz.slice(0, 50), color: cl ? cl.slice(0, 50) : null, price, old_price: oldPrice, stock_qty: stockQty });
      }
    }
    return { variants, description: rest };
  }
  return {
    variants: [{ label: "Standart", color: null, price, old_price: oldPrice, stock_qty: 10 }],
    description: text,
  };
}

async function finalizeWizardProduct(
  env: AppEnv,
  chatId: number,
  userId: number,
  draft: NewProductDraft,
  variants: Array<{ label: string; color: string | null; price: number; old_price: number | null; stock_qty: number }>,
  description: string,
  originUrl: string,
) {
  const actor = await getAdminRow(env.DB, userId);
  const sellerId = actor && actor.role === "seller" ? actor.id : null;
  const cat = await env.DB.prepare("SELECT icon FROM categories WHERE slug = ?")
    .bind(draft.category)
    .first<{ icon: string }>();
  const schema = getCategorySchema(draft.category);
  const emoji = cat?.icon || schema.defaultEmoji || "🛍";
  const productId = crypto.randomUUID();
  const parsedAttrs: Record<string, string> = {};
  const descLines: string[] = [];
  for (const rawLine of String(description || "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon > 1 && colon < 32) {
      const kLabel = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      const matched = schema.fields.find(
        (f) => f.key.toLowerCase() === kLabel || f.label.toLowerCase().includes(kLabel),
      );
      if (matched && val) {
        parsedAttrs[matched.key] = val;
        continue;
      }
    }
    descLines.push(line);
  }
  const finalDesc = descLines.join("\n").trim();
  const attrsJson = Object.keys(parsedAttrs).length ? JSON.stringify(parsedAttrs) : null;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT INTO products (id, name, category, emoji, description, image_url, seller_id, is_original, attributes_json) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
    ).bind(productId, draft.name, draft.category, emoji, finalDesc, draft.image_url, sellerId, attrsJson),
  ];
  const varRows: VariantRow[] = [];
  for (const v of variants) {
    const vid = crypto.randomUUID();
    const op = v.old_price && v.old_price > v.price ? v.old_price : null;
    stmts.push(
      env.DB.prepare(
        "INSERT INTO variants (id, product_id, label, color, price, old_price, stock_qty) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(vid, productId, v.label, v.color, v.price, op, v.stock_qty),
    );
    varRows.push({ id: vid, product_id: productId, label: v.label, color: v.color, image_url: null, price: v.price, old_price: op, stock_qty: v.stock_qty });
  }
  await env.DB.batch(stmts);
  await clearDraft(env.DB, userId);

  const snapshot = await buildProductSnapshot(
    env,
    {
      id: productId,
      name: draft.name,
      category: draft.category,
      emoji,
      description: finalDesc,
      image_url: draft.image_url,
      seller_id: sellerId,
      is_original: false,
      attributes: parsedAttrs,
      variants: varRows,
    },
    userId,
    "sales",
  );
  const pub = await publishProductPost(env, snapshot, {
    style: "sales",
    originUrl,
    telegramFileId: draft.telegram_file_id || null,
  });

  let statusLine: string;
  if (pub.sent_count > 0) {
    statusLine = `📣 <b>Kanal/guruhga post joylandi (${pub.sent_count} ta):</b> ${escapeTgHtml(pub.targets.join(", "))}`;
  } else if (!pub.targets.length) {
    statusLine = "ℹ️ <b>Kanal/guruh ulanmagan.</b> Ulang: <code>/channel @kanalingiz</code>";
  } else {
    statusLine = `⚠️ <b>Kanalga yuborilmadi:</b> ${escapeTgHtml(pub.errors.slice(0, 2).join("; "))}`;
  }

  await sendTelegramMessage(
    env,
    chatId,
    `✅ <b>Mahsulot do‘konga qo‘shildi!</b>\n\n${statusLine}\n\n<b>Post ko‘rinishi:</b>\n──────────────\n${pub.caption}`,
    {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "🔥 Sotuvchan", callback_data: `poststyle:sales:${productId}` },
            { text: "💎 Nafis", callback_data: `poststyle:premium:${productId}` },
            { text: "⚡ Qisqa", callback_data: `poststyle:minimal:${productId}` },
          ],
          [{ text: "📣 Kanalga qayta yuborish", callback_data: `repost:sales:${productId}` }],
          [{ text: "➕ Yana mahsulot qo‘shish", callback_data: "admin:new_product" }],
        ],
      },
    },
  );
}

async function askCategoryStep(env: AppEnv, chatId: number) {
  const catsRes = await env.DB.prepare("SELECT name, slug, icon FROM categories WHERE active = 1 ORDER BY created_at ASC").all<{
    name: string;
    slug: string;
    icon: string;
  }>();
  const rows: Array<Array<Record<string, unknown>>> = [];
  let row: Array<Record<string, unknown>> = [];
  for (const c of catsRes.results || []) {
    row.push({ text: `${c.icon || "✨"} ${c.name}`, callback_data: `newprod:cat:${c.slug}` });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: "❌ Bekor qilish", callback_data: "newprod:cancel" }]);
  await sendTelegramMessage(env, chatId, "📂 <b>Yangi mahsulot qo‘shish (1/5)</b>\n\nAvval mahsulot <b>kategoriyasini</b> tanlang:", {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows },
  });
}

async function startNewProductWizard(env: AppEnv, chatId: number, userId: number) {
  const role = await getUserRole(env, userId);
  if (role !== "admin" && role !== "seller") {
    await sendTelegramMessage(env, chatId, "Bu buyruq faqat administrator va sotuvchilar uchun.");
    return;
  }
  await saveDraft(env.DB, userId, { step: "category", image_url: null, name: "", category: "kiyim", price: 0, old_price: null });
  await askCategoryStep(env, chatId);
}

export async function handleTelegramUpdate(env: AppEnv, update: TelegramUpdate, originUrl: string): Promise<void> {
  const webappUrl = resolveWebappUrl(env, originUrl);

  if (update.callback_query) {
    const call = update.callback_query;
    const data = call.data || "";
    const userId = call.from.id;
    const chatId = call.message?.chat.id ?? userId;
    const msgId = call.message?.message_id;

    const answer = (text?: string, showAlert = false) =>
      tgApi(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: call.id,
        ...(text ? { text } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      });

    if (data.startsWith("lang:")) {
      const lang = data.slice(5) === "ru" ? "ru" : "uz";
      await upsertShopUser(env.DB, {
        telegram_user_id: userId,
        first_name: call.from.first_name,
        last_name: call.from.last_name,
        username: call.from.username,
        language: lang,
      });
      const role = await getUserRole(env, userId);
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: await welcomeText(env, call.from.first_name, lang),
          parse_mode: "HTML",
          reply_markup: shopKeyboard(webappUrl, role, lang),
        });
      }
      await answer(lang === "uz" ? "Til o‘zgartirildi ✓" : "Язык изменён ✓");
      return;
    }

    if (data.startsWith("menu:")) {
      const action = data.slice(5);
      const role = await getUserRole(env, userId);
      const lang = await getUserLang(env, userId);
      if (action === "lang" && msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: "🌐 Tilni tanlang / Выберите язык:",
          reply_markup: languageKeyboard(),
        });
        await answer();
      } else if (action === "home" && msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: await welcomeText(env, call.from.first_name, lang),
          parse_mode: "HTML",
          reply_markup: shopKeyboard(webappUrl, role, lang),
        });
        await answer();
      } else if (action === "catalog") {
        await sendCatalog(env, chatId, webappUrl, msgId);
        await answer();
      } else if (action === "orders") {
        await answer();
        await sendUserOrders(env, chatId, userId, webappUrl);
      } else if (action === "contact" && msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: await contactText(env, lang),
          parse_mode: "HTML",
          reply_markup: shopKeyboard(webappUrl, role, lang),
        });
        await answer();
      } else if (action === "help" && msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: helpText(lang),
          parse_mode: "HTML",
          reply_markup: shopKeyboard(webappUrl, role, lang),
        });
        await answer();
      } else if (action === "courier") {
        await answer();
        await sendCourierOrders(env, chatId, userId);
      } else if (action === "admin") {
        if (role !== "admin" && role !== "seller") {
          await answer("Bu bo‘lim faqat admin/sotuvchilar uchun", true);
          return;
        }
        const txt = await buildAdminSummary(env);
        if (msgId) {
          await tgApi(env.BOT_TOKEN, "editMessageText", {
            chat_id: chatId,
            message_id: msgId,
            text: txt,
            parse_mode: "HTML",
            reply_markup: adminPanelKeyboard(webappUrl),
          });
        }
        await answer("Yangilandi");
      }
      return;
    }

    if (data.startsWith("cat:")) {
      const slug = data.slice(4);
      const cat = await env.DB.prepare("SELECT name FROM categories WHERE slug = ?").bind(slug).first<{ name: string }>();
      const prodsRes = await env.DB.prepare(
        "SELECT * FROM products WHERE category = ? ORDER BY created_at DESC LIMIT 10",
      )
        .bind(slug)
        .all<ProductRow>();
      const prods = prodsRes.results || [];
      const catName = escapeTgHtml(cat?.name || slug);
      if (!prods.length) {
        await sendCatalog(env, chatId, webappUrl, msgId);
        await answer("Bu bo‘limda hali mahsulot yo‘q");
        return;
      }
      const rows: Array<Array<Record<string, unknown>>> = [];
      for (const p of prods) {
        const minP = await env.DB.prepare("SELECT MIN(price) AS mp FROM variants WHERE product_id = ?")
          .bind(p.id)
          .first<{ mp: number | null }>();
        const hint = minP?.mp ? ` · ${formatMoney(minP.mp)}` : "";
        rows.push([{ text: `${p.emoji || "🛍"} ${p.name.slice(0, 32)}${hint}`, callback_data: `prod:${p.id}` }]);
      }
      rows.push([
        { text: "⬅️ Kategoriyalar", callback_data: "menu:catalog" },
        { text: "🛍 Do‘kon", web_app: { url: webappUrl } },
      ]);
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: `📂 <b>${catName}</b> (${prods.length} ta mahsulot)\n\nBatafsil ko‘rish uchun mahsulotni tanlang:`,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: rows },
        });
      }
      await answer();
      return;
    }

    if (data.startsWith("prod:")) {
      const pid = data.slice(5);
      const prod = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(pid).first<ProductRow>();
      if (!prod) {
        await answer("Mahsulot topilmadi", true);
        return;
      }
      const varsRes = await env.DB.prepare("SELECT * FROM variants WHERE product_id = ?").bind(pid).all<VariantRow>();
      const snapshot = await buildProductSnapshot(env, { ...prod, variants: varsRes.results || [] });
      const text = generateProductPostCopy(snapshot, "minimal");
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "🛒 Mini App orqali buyurtma berish", web_app: { url: webappUrl } }],
              [
                { text: "⬅️ Orqaga", callback_data: `cat:${prod.category}` },
                { text: "🏠 Bosh menyu", callback_data: "menu:home" },
              ],
            ],
          },
        });
      }
      await answer();
      return;
    }

    if (data.startsWith("admin:")) {
      const role = await getUserRole(env, userId);
      if (role !== "admin" && role !== "seller") {
        await answer("Ruxsat yo‘q", true);
        return;
      }
      const action = data.slice(6);
      if (action === "low_stock") {
        const res = await env.DB.prepare(
          `SELECT v.label, v.stock_qty, p.name AS product_name
           FROM variants v JOIN products p ON p.id = v.product_id
           WHERE v.stock_qty <= ? ORDER BY v.stock_qty ASC LIMIT 20`,
        )
          .bind(LOW_STOCK_THRESHOLD)
          .all<{ label: string; stock_qty: number; product_name: string }>();
        const rows = res.results || [];
        const text = rows.length
          ? `⚠️ <b>Kam qolgan mahsulotlar (≤${LOW_STOCK_THRESHOLD} dona):</b>\n\n` +
            rows.map((r) => `• ${escapeTgHtml(r.product_name)} (${escapeTgHtml(r.label)}) — <b>${r.stock_qty} dona</b>`).join("\n")
          : "✅ Barcha mahsulotlar zaxirasi yetarli darajada!";
        if (msgId) {
          await tgApi(env.BOT_TOKEN, "editMessageText", {
            chat_id: chatId,
            message_id: msgId,
            text,
            parse_mode: "HTML",
            reply_markup: adminPanelKeyboard(webappUrl),
          });
        }
        await answer();
      } else if (action === "send_report") {
        if (role !== "admin") {
          await answer("Hisobot yuborish faqat administrator uchun", true);
          return;
        }
        await sendDailyReportToAdmins(env);
        await answer("Kunlik hisobot barcha adminlarga yuborildi ✓", true);
      } else if (action === "new_product") {
        await answer();
        await startNewProductWizard(env, chatId, userId);
      } else if (action === "channel") {
        await sendTelegramMessage(env, chatId, await channelHelpText(env, userId), { parse_mode: "HTML" });
        await answer();
      }
      return;
    }

    if (data.startsWith("newprod:")) {
      const action = data.slice(8);
      if (action === "cancel") {
        await clearDraft(env.DB, userId);
        if (msgId) {
          await tgApi(env.BOT_TOKEN, "editMessageText", {
            chat_id: chatId,
            message_id: msgId,
            text: "❌ Mahsulot qo‘shish bekor qilindi.",
          });
        }
        await answer("Bekor qilindi");
        return;
      }
      const draft = await getDraft(env.DB, userId);
      if (!draft) {
        await answer("Jarayon topilmadi, /newproduct yuboring", true);
        return;
      }
      if (action.startsWith("cat:")) {
        draft.category = action.slice(4);
        draft.step = "photo";
        await saveDraft(env.DB, userId, draft);
        const schema = getCategorySchema(draft.category);
        await sendTelegramMessage(
          env,
          chatId,
          `📸 <b>Yangi mahsulot (2/5)</b>\n\nKategoriya tanlandi: <b>${escapeTgHtml(draft.category)}</b> ${schema.defaultEmoji}\nEndi mahsulot <b>rasmini</b> yuboring.\n<i>(Rasmsiz davom etish uchun pastdagi tugmani bosing.)</i>`,
          { parse_mode: "HTML", reply_markup: newProdCancelKeyboard("newprod:skip_photo") },
        );
        await answer();
      } else if (action === "skip_photo") {
        draft.image_url = null;
        draft.step = "name";
        await saveDraft(env.DB, userId, draft);
        const schema = getCategorySchema(draft.category);
        await sendTelegramMessage(
          env,
          chatId,
          `✏️ <b>Yangi mahsulot (3/5)</b>\n\nMahsulot <b>nomini</b> yozing:\n<i>${escapeTgHtml(schema.namePlaceholder)}</i>`,
          { parse_mode: "HTML", reply_markup: newProdCancelKeyboard() },
        );
        await answer();
      } else if (action === "skip_details") {
        await answer("Saqlanmoqda...");
        await finalizeWizardProduct(
          env,
          chatId,
          userId,
          draft,
          [{ label: "Standart", color: null, price: draft.price, old_price: draft.old_price, stock_qty: 10 }],
          "",
          originUrl,
        );
      }
      return;
    }

    if (data.startsWith("poststyle:")) {
      const role = await getUserRole(env, userId);
      if (role !== "admin" && role !== "seller") {
        await answer("Ruxsat yo‘q", true);
        return;
      }
      const parts = data.split(":");
      const style: PostStyle = parts[1] === "premium" || parts[1] === "minimal" ? parts[1] : "sales";
      const productId = parts[2];
      const prod = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
      if (!prod) {
        await answer("Mahsulot topilmadi", true);
        return;
      }
      const varsRes = await env.DB.prepare("SELECT * FROM variants WHERE product_id = ?").bind(productId).all<VariantRow>();
      const snapshot = await buildProductSnapshot(env, { ...prod, variants: varsRes.results || [] }, userId, style);
      const caption = generateProductPostCopy(snapshot, style);
      const styleNames: Record<PostStyle, string> = {
        sales: "🔥 Sotuvchan",
        premium: "💎 Nafis butik",
        minimal: "⚡ Qisqa minimal",
      };
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: `✍️ <b>Post uslubi: ${styleNames[style]}</b>\n──────────────\n${caption}`,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "🔥 Sotuvchan", callback_data: `poststyle:sales:${productId}` },
                { text: "💎 Nafis", callback_data: `poststyle:premium:${productId}` },
                { text: "⚡ Qisqa", callback_data: `poststyle:minimal:${productId}` },
              ],
              [{ text: "📣 Shu uslubda kanalga joylash", callback_data: `repost:${style}:${productId}` }],
              [{ text: "➕ Yana mahsulot qo‘shish", callback_data: "admin:new_product" }],
            ],
          },
        });
      }
      await answer(`${styleNames[style]} tanlandi`);
      return;
    }

    if (data.startsWith("repost:")) {
      const role = await getUserRole(env, userId);
      if (role !== "admin" && role !== "seller") {
        await answer("Ruxsat yo‘q", true);
        return;
      }
      const rest = data.slice(7);
      const sep = rest.indexOf(":");
      const style: PostStyle =
        sep > 0 && (rest.slice(0, sep) === "premium" || rest.slice(0, sep) === "minimal")
          ? (rest.slice(0, sep) as PostStyle)
          : "sales";
      const productId = sep > 0 ? rest.slice(sep + 1) : rest;
      const prod = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
      if (!prod) {
        await answer("Mahsulot topilmadi", true);
        return;
      }
      const actor = await getAdminRow(env.DB, userId);
      if (role !== "admin" && (!actor || prod.seller_id !== actor.id)) {
        await answer("Faqat o‘zingizning mahsulotingizni joylaysiz", true);
        return;
      }
      const varsRes = await env.DB.prepare("SELECT * FROM variants WHERE product_id = ?").bind(productId).all<VariantRow>();
      const snapshot = await buildProductSnapshot(env, { ...prod, variants: varsRes.results || [] }, userId, style);
      const pub = await publishProductPost(env, snapshot, { style, originUrl });
      if (pub.sent_count > 0) {
        await answer(`📣 ${pub.sent_count} ta kanal/guruhga joylandi ✓`, true);
      } else if (!pub.targets.length) {
        await answer("Avval /channel @kanalingiz orqali kanal ulang", true);
      } else {
        await answer("Yuborishda xatolik. Botni kanalga admin qiling!", true);
      }
      return;
    }

    if (data.startsWith("cancel_order:")) {
      const orderId = data.slice(13);
      const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>();
      if (!order || order.telegram_user_id !== userId) {
        await answer("Bu buyurtma sizga tegishli emas", true);
        return;
      }
      if (order.status === "bekor" || order.status === "yetkazildi") {
        await answer("Bu buyurtmani bekor qilib bo‘lmaydi", true);
        return;
      }
      if (Date.now() - Date.parse(order.created_at) > 6 * 3600 * 1000) {
        await answer("Buyurtmani faqat 6 soat ichida bekor qilish mumkin", true);
        return;
      }
      const itemsRes = await env.DB.prepare("SELECT variant_id, qty FROM order_items WHERE order_id = ?")
        .bind(orderId)
        .all<{ variant_id: string | null; qty: number }>();
      const stmts: D1PreparedStatement[] = [];
      for (const it of itemsRes.results || []) {
        if (it.variant_id) {
          stmts.push(env.DB.prepare("UPDATE variants SET stock_qty = stock_qty + ? WHERE id = ?").bind(it.qty, it.variant_id));
        }
      }
      stmts.push(
        env.DB.prepare("UPDATE orders SET status = 'bekor' WHERE id = ?").bind(orderId),
        env.DB.prepare(
          "INSERT INTO order_status_events (id, order_id, status, note) VALUES (?, ?, 'bekor', 'Xaridor bot orqali bekor qildi')",
        ).bind(crypto.randomUUID(), orderId),
      );
      await env.DB.batch(stmts);
      const adminIds = await getAdminTelegramIds(env);
      const notice = `❌ Buyurtma xaridor tomonidan bekor qilindi: № ${orderId.slice(0, 8)}`;
      for (const aid of adminIds) await sendTelegramMessage(env, aid, notice);
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msgId,
          text: `❌ Buyurtma № ${orderId.slice(0, 8)} bekor qilindi.`,
        });
      }
      await answer("Buyurtma bekor qilindi");
      return;
    }

    if (data.startsWith("pickup:")) {
      const orderId = data.slice(7);
      const [order, courier] = await Promise.all([
        env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>(),
        env.DB.prepare("SELECT * FROM admins WHERE telegram_user_id = ? AND role = 'courier'")
          .bind(userId)
          .first<AdminRow>(),
      ]);
      if (!order || !courier || order.courier_id !== courier.id) {
        await answer("Bu buyurtma sizga tegishli emas", true);
        return;
      }
      if (order.status !== "yangi" && order.status !== "tayyor") {
        await answer("Bu buyurtma allaqachon olingan yoki yakunlangan", true);
        return;
      }
      await env.DB.batch([
        env.DB.prepare("UPDATE orders SET status = 'yolda', courier_collected_at = ? WHERE id = ?").bind(nowIso(), orderId),
        env.DB.prepare(
          "INSERT INTO order_status_events (id, order_id, status, note) VALUES (?, ?, 'yolda', 'Kuryer mahsulotlarni oldi')",
        ).bind(crypto.randomUUID(), orderId),
      ]);
      await sendTelegramMessage(env, order.telegram_user_id, `🛵 Buyurtmangiz yetkazilmoqda. № ${orderId.slice(0, 8)}`, {
        reply_markup: {
          inline_keyboard: [[{ text: "✅ Buyurtmani qabul qildim", callback_data: `received:${orderId}` }]],
        },
      });
      await answer("Xaridorga xabar yuborildi");
      return;
    }

    if (data.startsWith("received:")) {
      const orderId = data.slice(9);
      const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>();
      if (!order || order.telegram_user_id !== userId || order.status !== "yolda") {
        await answer("Bu buyurtmani tasdiqlab bo‘lmaydi", true);
        return;
      }
      await env.DB.batch([
        env.DB.prepare("UPDATE orders SET status = 'yetkazildi', customer_confirmed_at = ? WHERE id = ?").bind(nowIso(), orderId),
        env.DB.prepare(
          "INSERT INTO order_status_events (id, order_id, status, note) VALUES (?, ?, 'yetkazildi', 'Xaridor qabul qildi')",
        ).bind(crypto.randomUUID(), orderId),
      ]);
      const notice = `✅ Buyurtma yetkazildi: № ${orderId.slice(0, 8)}`;
      for (const aid of await getAdminTelegramIds(env)) await sendTelegramMessage(env, aid, notice);
      if (msgId) {
        await tgApi(env.BOT_TOKEN, "editMessageText", { chat_id: chatId, message_id: msgId, text: notice });
      }
      await answer("Rahmat! Buyurtmangiz muvaffaqiyatli yakunlandi.");
      return;
    }

    await answer();
    return;
  }

  // Handle regular messages
  const msg = update.message;
  if (!msg || !msg.from) return;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  if (text.startsWith("/start")) {
    await upsertShopUser(env.DB, {
      telegram_user_id: userId,
      first_name: msg.from.first_name,
      last_name: msg.from.last_name,
      username: msg.from.username,
    });
    await clearDraft(env.DB, userId);

    const parts = text.split(/\s+/);
    if (parts.length >= 2 && parts[1].startsWith("prod_")) {
      const pid = parts[1].slice(5).trim();
      const prod = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(pid).first<ProductRow>();
      if (prod) {
        const varsRes = await env.DB.prepare("SELECT * FROM variants WHERE product_id = ?").bind(pid).all<VariantRow>();
        const snapshot = await buildProductSnapshot(env, { ...prod, variants: varsRes.results || [] });
        const caption = generateProductPostCopy(snapshot, "sales");
        const replyMarkup = {
          inline_keyboard: [
            [{ text: "🛒 Mini App orqali buyurtma berish", web_app: { url: webappUrl } }],
            [{ text: "🏠 Bosh menyu", callback_data: "menu:home" }],
          ],
        };
        const storedPhoto = await loadStoredImageBytes(env, prod.image_url, webappUrl);
        let sentPhoto = false;
        if (storedPhoto) {
          const pr = await tgSendPhotoMultipart(
            env.BOT_TOKEN,
            chatId,
            storedPhoto.bytes,
            storedPhoto.filename,
            storedPhoto.contentType,
            caption.slice(0, 1020),
            { parse_mode: "HTML", reply_markup: replyMarkup },
          );
          sentPhoto = pr.ok;
        }
        if (!sentPhoto) {
          await sendTelegramMessage(env, chatId, caption, {
            parse_mode: "HTML",
            reply_markup: replyMarkup,
          });
        }
        return;
      }
    }

    const role = await getUserRole(env, userId);
    const lang = await getUserLang(env, userId);
    await sendTelegramMessage(env, chatId, await welcomeText(env, msg.from.first_name, lang), {
      parse_mode: "HTML",
      reply_markup: shopKeyboard(webappUrl, role, lang),
    });
    return;
  }

  if (text.startsWith("/catalog")) {
    await sendCatalog(env, chatId, webappUrl);
    return;
  }
  if (text.startsWith("/orders")) {
    await sendUserOrders(env, chatId, userId, webappUrl);
    return;
  }
  if (text.startsWith("/lang")) {
    await sendTelegramMessage(env, chatId, "🌐 Tilni tanlang / Выберите язык:", { reply_markup: languageKeyboard() });
    return;
  }
  if (text.startsWith("/contact")) {
    const role = await getUserRole(env, userId);
    const lang = await getUserLang(env, userId);
    await sendTelegramMessage(env, chatId, await contactText(env, lang), {
      parse_mode: "HTML",
      reply_markup: shopKeyboard(webappUrl, role, lang),
    });
    return;
  }
  if (text.startsWith("/help")) {
    const role = await getUserRole(env, userId);
    const lang = await getUserLang(env, userId);
    await sendTelegramMessage(env, chatId, helpText(lang), {
      parse_mode: "HTML",
      reply_markup: shopKeyboard(webappUrl, role, lang),
    });
    return;
  }
  if (text.startsWith("/admin")) {
    const role = await getUserRole(env, userId);
    if (role !== "admin" && role !== "seller") {
      await sendTelegramMessage(env, chatId, "Bu buyruq faqat administrator va sotuvchilar uchun.");
      return;
    }
    await sendTelegramMessage(env, chatId, await buildAdminSummary(env), {
      parse_mode: "HTML",
      reply_markup: adminPanelKeyboard(webappUrl),
    });
    return;
  }
  if (text.startsWith("/courier")) {
    await sendCourierOrders(env, chatId, userId);
    return;
  }
  if (text.startsWith("/cancel")) {
    await clearDraft(env.DB, userId);
    await sendTelegramMessage(env, chatId, "❌ Jarayon bekor qilindi.");
    return;
  }
  if (text.startsWith("/newproduct") || text.startsWith("/addproduct")) {
    await startNewProductWizard(env, chatId, userId);
    return;
  }
  if (text.startsWith("/channel")) {
    const role = await getUserRole(env, userId);
    if (role !== "admin" && role !== "seller") {
      await sendTelegramMessage(env, chatId, "Bu buyruq faqat administrator va sotuvchilar uchun.");
      return;
    }
    const arg = text.replace(/^\/channel(@\S+)?/i, "").trim();
    if (!arg) {
      await sendTelegramMessage(env, chatId, await channelHelpText(env, userId), { parse_mode: "HTML" });
      return;
    }
    let staff = await getAdminRow(env.DB, userId);
    if (!staff) {
      const sid = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO admins (id, telegram_user_id, full_name, role, orders_enabled) VALUES (?, ?, ?, ?, 1)",
      )
        .bind(sid, userId, msg.from.first_name || null, isConfiguredAdmin(env, userId) ? "admin" : "seller")
        .run();
      staff = (await getAdminRow(env.DB, userId))!;
    }
    if (["off", "clear", "none", "ochir", "o‘chir"].includes(arg.toLowerCase())) {
      await env.DB.prepare("UPDATE admins SET channel_id = NULL WHERE id = ?").bind(staff.id).run();
      await sendTelegramMessage(env, chatId, "✅ Shaxsiy kanal/guruh uzildi.");
      return;
    }
    const targets = parseChatTargets(arg);
    if (!targets.length) {
      await sendTelegramMessage(env, chatId, "⚠️ Noto‘g‘ri format. Masalan: <code>/channel @kanalingiz</code>", {
        parse_mode: "HTML",
      });
      return;
    }
    const joined = targets.join(", ");
    await env.DB.prepare("UPDATE admins SET channel_id = ? WHERE id = ?").bind(joined, staff.id).run();
    await sendTelegramMessage(
      env,
      chatId,
      `✅ <b>Kanal/guruh saqlandi:</b> <code>${escapeTgHtml(joined)}</code>\n\nEndi yangi mahsulot qo‘shganingizda chiroyli post avtomatik joylanadi! 🚀`,
      { parse_mode: "HTML" },
    );
    return;
  }

  // Check active D1 wizard draft
  const draft = await getDraft(env.DB, userId);
  if (draft) {
    if (draft.step === "photo") {
      const photoCandidates: Array<{ file_id: string; file_size?: number }> = [];
      if (msg.photo && msg.photo.length) {
        photoCandidates.push(...msg.photo);
      } else if (msg.document && (msg.document.mime_type || "").startsWith("image/")) {
        photoCandidates.push({ file_id: msg.document.file_id, file_size: msg.document.file_size });
      }
      if (photoCandidates.length) {
        const stored = await downloadTelegramPhotoToStorage(env, photoCandidates);
        if (!stored) {
          await sendTelegramMessage(
            env,
            chatId,
            "⚠️ Rasmni saqlab bo‘lmadi (hajmi juda katta bo‘lishi mumkin). Iltimos, rasmni oddiy foto sifatida (siqilgan holda) qayta yuboring:",
            { reply_markup: newProdCancelKeyboard("newprod:skip_photo") },
          );
          return;
        }
        draft.image_url = stored.imageUrl;
        draft.telegram_file_id = stored.fileId;
        draft.step = "name";
        await saveDraft(env.DB, userId, draft);
        const schema = getCategorySchema(draft.category);
        await sendTelegramMessage(
          env,
          chatId,
          `✅ Rasm muvaffaqiyatli yuklandi va platformaga saqlandi!\n\n✏️ <b>Yangi mahsulot (3/5)</b>\n\nMahsulot <b>nomini</b> yozing:\n<i>${escapeTgHtml(schema.namePlaceholder)}</i>`,
          { parse_mode: "HTML", reply_markup: newProdCancelKeyboard() },
        );
        return;
      }
      await sendTelegramMessage(env, chatId, "📸 Iltimos, mahsulot rasmini yuboring (foto yoki rasm fayli) yoki o‘tkazib yuboring.", {
        reply_markup: newProdCancelKeyboard("newprod:skip_photo"),
      });
      return;
    }
    if (draft.step === "name") {
      if (text.length < 2 || text.length > 200) {
        await sendTelegramMessage(env, chatId, "⚠️ Mahsulot nomini 2–200 belgi oralig‘ida yozing.");
        return;
      }
      draft.name = text;
      draft.step = "price";
      await saveDraft(env.DB, userId, draft);
      await sendTelegramMessage(
        env,
        chatId,
        "💰 <b>Yangi mahsulot (4/5)</b>\n\nNarxni so‘mda yozing:\n• Oddiy narx: <code>250000</code>\n• Chegirmali (yangi va eski): <code>250000 320000</code>",
        { parse_mode: "HTML", reply_markup: newProdCancelKeyboard() },
      );
      return;
    }
    if (draft.step === "category") {
      await askCategoryStep(env, chatId);
      return;
    }
    if (draft.step === "price") {
      const nums = (text.match(/\d[\d\s]*/g) || [])
        .map((n) => Number.parseInt(n.replace(/\s+/g, ""), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      if (!nums.length) {
        await sendTelegramMessage(env, chatId, "⚠️ Narxni raqam bilan yozing. Masalan: <code>250000</code>", {
          parse_mode: "HTML",
        });
        return;
      }
      draft.price = nums[0];
      draft.old_price = nums.length > 1 && nums[1] > nums[0] ? nums[1] : null;
      draft.step = "details";
      await saveDraft(env.DB, userId, draft);
      const schema = getCategorySchema(draft.category);
      const sampleAttrLines = schema.fields
        .slice(0, 3)
        .map((f) => `${f.label}: ${f.placeholder.replace(/^Masalan:\s*/i, "").split("/")[0].trim()}`)
        .join("\n");
      await sendTelegramMessage(
        env,
        chatId,
        `📏 <b>Yangi mahsulot (5/5) — Kategoriya xususiyatlari</b>\n\n1-qatorda ${escapeTgHtml(schema.variantLabelTitle.toLowerCase())}, rang va sonini, keyingi qatorlarda xususiyatlarni yozing:\n<code>${escapeTgHtml(schema.variantPlaceholder.replace(/\s*\/\s*/g, ", "))} | Oq, Qora | 10\n${escapeTgHtml(sampleAttrLines)}</code>`,
        { parse_mode: "HTML", reply_markup: newProdCancelKeyboard("newprod:skip_details") },
      );
      return;
    }
    if (draft.step === "details") {
      const parsed = parseDetailsInput(text, draft.price, draft.old_price);
      await finalizeWizardProduct(env, chatId, userId, draft, parsed.variants, parsed.description, originUrl);
      return;
    }
  }

  // Fallback prompt
  const role = await getUserRole(env, userId);
  const lang = await getUserLang(env, userId);
  await sendTelegramMessage(env, chatId, "Quyidagi tugmalar orqali do‘kondan foydalanishingiz mumkin 👇", {
    reply_markup: shopKeyboard(webappUrl, role, lang),
  });
}

export async function setupTelegramWebhookAndMenu(env: AppEnv, originUrl: string) {
  const webappUrl = resolveWebappUrl(env, originUrl);
  const webhookUrl = `${webappUrl}/telegram/webhook`;
  const [whRes, cmdRes, menuRes] = await Promise.all([
    tgApi(env.BOT_TOKEN, "setWebhook", {
      url: webhookUrl,
      ...(env.WEBHOOK_SECRET ? { secret_token: env.WEBHOOK_SECRET } : {}),
      drop_pending_updates: true,
    }),
    tgApi(env.BOT_TOKEN, "setMyCommands", { commands: BOT_COMMANDS }),
    tgApi(env.BOT_TOKEN, "setChatMenuButton", {
      menu_button: { type: "web_app", text: "🛍 Do‘kon", web_app: { url: webappUrl } },
    }),
  ]);
  return { webhook_url: webhookUrl, webhook: whRes.ok, commands: cmdRes.ok, menu_button: menuRes.ok };
}
