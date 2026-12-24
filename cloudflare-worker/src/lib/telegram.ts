import { getAdminIdsFromEnv } from "./auth";
import { parseAttributesJson } from "./category-schemas";
import { formatMoney, generateProductPostCopy, type PostStyle, type ProductSnapshot } from "./copywriting";
import type { AdminRow, AppEnv, StoreSettingsRow, VariantRow } from "./types";

export const LOW_STOCK_THRESHOLD = 3;

export function normalizeChatTarget(raw: string): string {
  let value = String(raw || "").trim();
  if (!value) return "";
  value = value.replace(/^https?:\/\/t\.me\//i, "@").replace(/^t\.me\//i, "@");
  if (value.startsWith("@")) {
    const handle = value.split("?")[0].split("/")[0].trim();
    return handle.length > 1 ? handle : "";
  }
  return value;
}

export function parseChatTargets(...rawValues: Array<string | string[] | null | undefined>): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    if (!raw) continue;
    const items = Array.isArray(raw) ? raw : String(raw).split(/[,;\n]+/);
    for (const item of items) {
      const normalized = normalizeChatTarget(item);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(normalized);
      }
    }
  }
  return targets;
}

export async function tgApi(
  botToken: string | undefined,
  method: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; description?: string; result?: unknown }> {
  if (!botToken) return { ok: false, status: 0, description: "BOT_TOKEN sozlanmagan" };
  try {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: unknown;
    };
    return {
      ok: resp.ok && body.ok !== false,
      status: resp.status,
      description: body.description,
      result: body.result,
    };
  } catch (err) {
    return { ok: false, status: 0, description: err instanceof Error ? err.message : "Network error" };
  }
}

export async function tgSendPhotoMultipart(
  botToken: string | undefined,
  chatId: number | string,
  bytes: Uint8Array,
  filename: string,
  contentType: string,
  caption: string,
  extra: Record<string, unknown> = {},
): Promise<{ ok: boolean; status: number; description?: string; result?: unknown }> {
  if (!botToken) return { ok: false, status: 0, description: "BOT_TOKEN sozlanmagan" };
  try {
    const fd = new FormData();
    fd.append("chat_id", String(chatId));
    const safeBytes = new Uint8Array(bytes.byteLength);
    safeBytes.set(bytes);
    fd.append("photo", new Blob([safeBytes.buffer], { type: contentType || "image/jpeg" }), filename || "photo.jpg");
    if (caption) fd.append("caption", caption);
    if (extra.parse_mode) fd.append("parse_mode", String(extra.parse_mode));
    if (extra.reply_markup) fd.append("reply_markup", JSON.stringify(extra.reply_markup));

    const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: "POST",
      body: fd,
    });
    const body = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: unknown;
    };
    return {
      ok: resp.ok && body.ok !== false,
      status: resp.status,
      description: body.description,
      result: body.result,
    };
  } catch (err) {
    return { ok: false, status: 0, description: err instanceof Error ? err.message : "Network error" };
  }
}

export async function loadStoredImageBytes(
  env: AppEnv,
  rawImgUrl: string | null | undefined,
  baseUrl?: string,
): Promise<{ bytes: Uint8Array; filename: string; contentType: string } | null> {
  if (!rawImgUrl) return null;
  const trimmed = rawImgUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("/product-images/")) {
    const filename = trimmed.slice("/product-images/".length).split("?")[0];
    if (filename && !filename.includes("..") && !filename.includes("/")) {
      if (env.IMAGES) {
        const obj = await env.IMAGES.get(filename);
        if (obj) {
          const buf = await obj.arrayBuffer();
          return {
            bytes: new Uint8Array(buf),
            filename,
            contentType: obj.httpMetadata?.contentType || "image/jpeg",
          };
        }
      }
      const dbImg = await env.DB.prepare("SELECT content_type, data FROM uploaded_images WHERE filename = ?")
        .bind(filename)
        .first<{ content_type: string; data: number[] | ArrayBuffer }>();
      if (dbImg && dbImg.data) {
        const bytes = dbImg.data instanceof ArrayBuffer ? new Uint8Array(dbImg.data) : new Uint8Array(dbImg.data);
        if (bytes.byteLength > 0) {
          return { bytes, filename, contentType: dbImg.content_type || "image/jpeg" };
        }
      }
    }
  }

  if (trimmed.startsWith("/") && env.ASSETS) {
    try {
      const origin = (baseUrl || env.WEBAPP_URL || "https://assets.local").replace(/\/+$/, "");
      const assetResp = await env.ASSETS.fetch(new Request(`${origin}${trimmed}`));
      if (assetResp.ok) {
        const buf = await assetResp.arrayBuffer();
        if (buf.byteLength > 0) {
          const filename = trimmed.split("/").pop()?.split("?")[0] || "image.jpg";
          return {
            bytes: new Uint8Array(buf),
            filename,
            contentType: assetResp.headers.get("content-type") || "image/jpeg",
          };
        }
      }
    } catch {
      // ignore asset fetch error
    }
  }

  return null;
}

function clampPhotoCaption(htmlCaption: string): string {
  if (htmlCaption.length <= 1020) return htmlCaption;
  // Strip tags safely if over Telegram's 1024-char sendPhoto caption limit
  return htmlCaption.replace(/<[^>]+>/g, "").slice(0, 1017) + "...";
}

export async function sendTelegramMessage(
  env: AppEnv,
  chatId: number | string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  const res = await tgApi(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text,
    ...extra,
  });
  return res.ok;
}

export async function sendTelegramMessagesBatch(
  env: AppEnv,
  messages: Array<[number | string, string]>,
): Promise<void> {
  for (const [chatId, text] of messages) {
    await sendTelegramMessage(env, chatId, text);
  }
}

export async function sendBroadcastMessages(
  env: AppEnv,
  chatIds: number[],
  text: string,
  imageUrl: string | null,
): Promise<number> {
  if (!env.BOT_TOKEN || !chatIds.length) return 0;
  let sent = 0;
  const resolvedUrl =
    imageUrl && imageUrl.startsWith("/") && env.WEBAPP_URL
      ? `${env.WEBAPP_URL.replace(/\/+$/, "")}${imageUrl}`
      : imageUrl;

  for (const chatId of chatIds) {
    if (resolvedUrl) {
      const res = await tgApi(env.BOT_TOKEN, "sendPhoto", {
        chat_id: chatId,
        photo: resolvedUrl,
        caption: text.slice(0, 1024),
      });
      if (res.ok) sent++;
    } else {
      if (await sendTelegramMessage(env, chatId, text)) sent++;
    }
  }
  return sent;
}

export async function getAdminTelegramIds(env: AppEnv): Promise<number[]> {
  const ids = new Set<number>(getAdminIdsFromEnv(env));
  const rows = await env.DB.prepare("SELECT telegram_user_id FROM admins WHERE role = 'admin'").all<{
    telegram_user_id: number;
  }>();
  for (const row of rows.results || []) ids.add(row.telegram_user_id);
  return Array.from(ids);
}

export function formatLowStockText(
  items: Array<{ product_name: string; variant_label: string; stock_qty: number }>,
): string {
  if (!items.length) return "";
  const lines = ["⚠️ Ombor zaxirasi kamaymoqda:\n"];
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.product_name}::${item.variant_label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`• ${item.product_name} (${item.variant_label}) — ${item.stock_qty} dona qoldi`);
  }
  return lines.join("\n");
}

export async function resolveProductChatTargets(
  env: AppEnv,
  sellerId?: string | null,
  actorTelegramId?: number | null,
): Promise<string[]> {
  const sources: Array<string | null | undefined> = [];
  if (sellerId) {
    const seller = await env.DB.prepare("SELECT channel_id FROM admins WHERE id = ?")
      .bind(sellerId)
      .first<{ channel_id: string | null }>();
    if (seller?.channel_id) sources.push(seller.channel_id);
  }
  if (actorTelegramId) {
    const actor = await env.DB.prepare("SELECT channel_id FROM admins WHERE telegram_user_id = ?")
      .bind(actorTelegramId)
      .first<{ channel_id: string | null }>();
    if (actor?.channel_id) sources.push(actor.channel_id);
  }
  const store = await env.DB.prepare("SELECT channel_id FROM store_settings WHERE id = 'default'").first<{
    channel_id: string;
  }>();
  if (store?.channel_id) sources.push(store.channel_id);
  if (env.PRODUCT_CHAT_IDS) sources.push(env.PRODUCT_CHAT_IDS);
  return parseChatTargets(...sources);
}

export async function buildProductSnapshot(
  env: AppEnv,
  product: {
    id: string;
    name: string;
    category: string;
    emoji: string;
    description: string;
    image_url: string | null;
    seller_id: string | null;
    is_original?: boolean | number;
    is_cheapest_in_category?: boolean;
    attributes?: Record<string, string>;
    attributes_json?: string | null;
    variants: VariantRow[];
  },
  actorTelegramId?: number | null,
  postStyle: PostStyle = "sales",
): Promise<ProductSnapshot> {
  const store = await env.DB.prepare("SELECT * FROM store_settings WHERE id = 'default'").first<StoreSettingsRow>();
  let sellerName: string | null = null;
  let phone = store?.phone || "";
  if (product.seller_id) {
    const seller = await env.DB.prepare("SELECT full_name, phone FROM admins WHERE id = ?")
      .bind(product.seller_id)
      .first<{ full_name: string | null; phone: string | null }>();
    if (seller?.full_name) sellerName = seller.full_name;
    if (seller?.phone) phone = seller.phone;
  }
  const chatIds = await resolveProductChatTargets(env, product.seller_id, actorTelegramId);
  const attrs = product.attributes || parseAttributesJson(product.attributes_json);
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    emoji: product.emoji || "🛍",
    description: product.description || "",
    image_url: product.image_url,
    store_name: store?.store_name || "Saroy Savdo",
    seller_name: sellerName,
    bot_username: (store?.telegram_username || "").trim(),
    city: store?.city || "Toshkent",
    delivery_note: store?.delivery_note || "1 kunda yetkazish",
    phone,
    post_style: postStyle,
    chat_ids: chatIds,
    is_original: Boolean(product.is_original),
    is_cheapest_in_category: Boolean(product.is_cheapest_in_category),
    attributes: attrs,
    variants: product.variants.map((v) => ({
      label: v.label,
      color: v.color,
      price: v.price,
      old_price: v.old_price,
      stock_qty: v.stock_qty,
    })),
  };
}

function buildOrderButtonMarkup(product: ProductSnapshot, webappUrl: string): Record<string, unknown> | undefined {
  const handle = (product.bot_username || "").trim().replace(/^@/, "");
  let orderUrl = "";
  if (handle && /^[A-Za-z0-9_]{3,}$/.test(handle)) {
    orderUrl =
      handle.toLowerCase().endsWith("bot") && product.id
        ? `https://t.me/${handle}?start=prod_${product.id}`
        : `https://t.me/${handle}`;
  } else if (webappUrl && webappUrl.startsWith("https://")) {
    orderUrl = webappUrl;
  }
  if (!orderUrl) return undefined;
  return {
    inline_keyboard: [[{ text: "🛍 Buyurtma berish", url: orderUrl }]],
  };
}

export async function publishProductPost(
  env: AppEnv,
  product: ProductSnapshot,
  opts: {
    chatIds?: string[] | null;
    style?: PostStyle;
    customCaption?: string | null;
    originUrl?: string;
    telegramFileId?: string | null;
  } = {},
): Promise<{ ok: boolean; sent_count: number; targets: string[]; caption: string; errors: string[] }> {
  const targets = parseChatTargets(opts.chatIds ?? product.chat_ids);
  const caption =
    opts.customCaption && opts.customCaption.trim()
      ? opts.customCaption.trim().slice(0, 1020)
      : generateProductPostCopy(product, opts.style);

  if (!caption) {
    return { ok: false, sent_count: 0, targets, caption: "", errors: ["Mahsulot narxi topilmadi"] };
  }
  if (!targets.length) {
    return { ok: false, sent_count: 0, targets: [], caption, errors: ["Kanal yoki guruh ulanmagan"] };
  }
  if (!env.BOT_TOKEN) {
    return { ok: false, sent_count: 0, targets, caption, errors: ["BOT_TOKEN sozlanmagan"] };
  }

  const baseUrl = (env.WEBAPP_URL || opts.originUrl || "").replace(/\/+$/, "");
  const replyMarkup = buildOrderButtonMarkup(product, baseUrl);
  const rawImg = product.image_url;
  const fullImgUrl = rawImg && rawImg.startsWith("/") && baseUrl ? `${baseUrl}${rawImg}` : rawImg;
  const photoCaption = clampPhotoCaption(caption);
  const storedPhoto = !opts.telegramFileId ? await loadStoredImageBytes(env, rawImg, baseUrl) : null;

  let sent = 0;
  const errors: string[] = [];

  for (const chatId of targets) {
    let res: { ok: boolean; status: number; description?: string; result?: unknown };
    if (opts.telegramFileId) {
      res = await tgApi(env.BOT_TOKEN, "sendPhoto", {
        chat_id: chatId,
        photo: opts.telegramFileId,
        caption: photoCaption,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } else if (storedPhoto) {
      res = await tgSendPhotoMultipart(
        env.BOT_TOKEN,
        chatId,
        storedPhoto.bytes,
        storedPhoto.filename,
        storedPhoto.contentType,
        photoCaption,
        {
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        },
      );
    } else if (fullImgUrl) {
      res = await tgApi(env.BOT_TOKEN, "sendPhoto", {
        chat_id: chatId,
        photo: fullImgUrl,
        caption: photoCaption,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      if (!res.ok && /^https?:\/\//i.test(fullImgUrl)) {
        try {
          const imgResp = await fetch(fullImgUrl);
          if (imgResp.ok) {
            const buf = new Uint8Array(await imgResp.arrayBuffer());
            if (buf.byteLength > 0) {
              res = await tgSendPhotoMultipart(
                env.BOT_TOKEN,
                chatId,
                buf,
                fullImgUrl.split("/").pop()?.split("?")[0] || "product.jpg",
                imgResp.headers.get("content-type") || "image/jpeg",
                photoCaption,
                {
                  parse_mode: "HTML",
                  ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                },
              );
            }
          }
        } catch {
          // keep original error
        }
      }
    } else {
      res = await tgApi(env.BOT_TOKEN, "sendMessage", {
        chat_id: chatId,
        text: caption,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    }
    if (res.ok) {
      sent++;
    } else {
      errors.push(`${chatId}: ${res.description || res.status || "xato"}`);
    }
  }

  return { ok: sent > 0, sent_count: sent, targets, caption, errors };
}

export function getTashkentDateStr(now = new Date()): string {
  // Asia/Tashkent is UTC+5 year-round (no DST)
  const localMs = now.getTime() + 5 * 3600 * 1000;
  return new Date(localMs).toISOString().slice(0, 10);
}

export function getTashkentDayUtcBounds(dayStr: string): { startIso: string; endIso: string } {
  const startMs = Date.parse(`${dayStr}T00:00:00Z`) - 5 * 3600 * 1000;
  const endMs = startMs + 24 * 3600 * 1000;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

export async function buildDailyReport(env: AppEnv, dayStr?: string) {
  const day = dayStr || getTashkentDateStr();
  const { startIso, endIso } = getTashkentDayUtcBounds(day);

  const ordersRes = await env.DB.prepare(
    "SELECT id, total FROM orders WHERE created_at >= ? AND created_at < ? AND status != 'bekor'",
  )
    .bind(startIso, endIso)
    .all<{ id: string; total: number }>();

  const orders = ordersRes.results || [];
  const ordersCount = orders.length;
  const revenue = orders.reduce((s, o) => s + Number(o.total || 0), 0);

  const tally = new Map<string, number>();
  let itemsSold = 0;

  if (orders.length) {
    const placeholders = orders.map(() => "?").join(",");
    const itemsRes = await env.DB.prepare(
      `SELECT product_name, qty FROM order_items WHERE order_id IN (${placeholders})`,
    )
      .bind(...orders.map((o) => o.id))
      .all<{ product_name: string; qty: number }>();
    for (const it of itemsRes.results || []) {
      itemsSold += it.qty;
      tally.set(it.product_name, (tally.get(it.product_name) || 0) + it.qty);
    }
  }

  const top = Array.from(tally.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const lines = [
    `📊 Kunlik hisobot — ${day}`,
    "",
    `Buyurtmalar soni: ${ordersCount} ta`,
    `Umumiy tushum: ${formatMoney(revenue)}`,
    `Sotilgan mahsulotlar: ${itemsSold} dona`,
    "",
    "Top mahsulotlar:",
  ];
  if (top.length) {
    top.forEach(([name, qty], idx) => lines.push(`${idx + 1}. ${name} — ${qty} dona`));
  } else {
    lines.push("Bugun sotuv bo‘lmadi");
  }

  return {
    date: day,
    orders_count: ordersCount,
    revenue,
    items_sold: itemsSold,
    top_products: top.map(([name, qty]) => ({ name, qty })),
    report_text: lines.join("\n"),
  };
}

export async function sendDailyReportToAdmins(env: AppEnv) {
  const report = await buildDailyReport(env);
  const adminIds = await getAdminTelegramIds(env);
  for (const aid of adminIds) {
    await sendTelegramMessage(env, aid, report.report_text);
  }
  return report;
}

export async function sendAbandonedCartReminders(env: AppEnv, idleMinutes = 120): Promise<number> {
  const cutoffIso = new Date(Date.now() - Math.max(0, idleMinutes) * 60 * 1000).toISOString();
  const stale = await env.DB.prepare(
    `SELECT c.id, c.telegram_user_id, c.qty, p.name AS product_name, v.label AS variant_label, v.price AS variant_price
     FROM cart_items c
     JOIN products p ON p.id = c.product_id
     LEFT JOIN variants v ON v.id = c.variant_id
     WHERE c.reminded_at IS NULL AND c.updated_at <= ?`,
  )
    .bind(cutoffIso)
    .all<{
      id: string;
      telegram_user_id: number;
      qty: number;
      product_name: string;
      variant_label: string | null;
      variant_price: number | null;
    }>();

  const rows = stale.results || [];
  if (!rows.length) return 0;

  const grouped = new Map<number, typeof rows>();
  for (const r of rows) {
    const arr = grouped.get(r.telegram_user_id) || [];
    arr.push(r);
    grouped.set(r.telegram_user_id, arr);
  }

  let reminded = 0;
  const nowIso = new Date().toISOString();
  for (const [userId, items] of grouped.entries()) {
    const lines = ["🛒 Savatingizda sizni kutayotgan mahsulotlar bor!\n"];
    let total = 0;
    for (const it of items) {
      const price = Number(it.variant_price || 0);
      const lbl = it.variant_label ? ` (${it.variant_label})` : "";
      lines.push(`• ${it.product_name}${lbl} × ${it.qty} — ${formatMoney(price * it.qty)}`);
      total += price * it.qty;
    }
    lines.push(`\nJami: ${formatMoney(total)}`);
    lines.push("Mahsulotlar tugab qolmasidan buyurtmani rasmiylashtiring! 👇");
    if (await sendTelegramMessage(env, userId, lines.join("\n"))) {
      reminded++;
    }
    for (const it of items) {
      await env.DB.prepare("UPDATE cart_items SET reminded_at = ? WHERE id = ?").bind(nowIso, it.id).run();
    }
  }
  return reminded;
}

export async function sendCourierPlans(env: AppEnv): Promise<void> {
  const couriersRes = await env.DB.prepare("SELECT * FROM admins WHERE role = 'courier'").all<AdminRow>();
  for (const courier of couriersRes.results || []) {
    const ordersRes = await env.DB.prepare(
      `SELECT o.id, o.seller_id, s.full_name AS seller_name, s.phone AS seller_phone, s.latitude AS seller_lat, s.longitude AS seller_lng
       FROM orders o
       LEFT JOIN admins s ON s.id = o.seller_id
       WHERE o.courier_id = ? AND o.status IN ('yangi', 'tayyor')`,
    )
      .bind(courier.id)
      .all<{
        id: string;
        seller_id: string | null;
        seller_name: string | null;
        seller_phone: string | null;
        seller_lat: string | null;
        seller_lng: string | null;
      }>();
    const orders = ordersRes.results || [];
    if (!orders.length) continue;

    const groups = new Map<string, typeof orders>();
    for (const o of orders) {
      const key = o.seller_id || "none";
      const arr = groups.get(key) || [];
      arr.push(o);
      groups.set(key, arr);
    }

    const lines = ["🛵 Olinadigan buyurtmalaringiz:"];
    for (const group of groups.values()) {
      const first = group[0];
      const name = first.seller_name || "Sotuvchi";
      const phone = first.seller_phone || "Telefon kiritilmagan";
      const loc =
        first.seller_lat && first.seller_lng
          ? `https://maps.google.com/?q=${first.seller_lat},${first.seller_lng}`
          : "Lokatsiya kiritilmagan";
      lines.push(`\n• ${name} — ${group.length} ta buyurtma\n📞 ${phone}\n📍 ${loc}`);
    }
    lines.push("\nBatafsil: botga /courier yuboring.");
    await sendTelegramMessage(env, courier.telegram_user_id, lines.join("\n"));
  }
}

export async function resetDailyCapacity(env: AppEnv): Promise<void> {
  await env.DB.prepare(
    "UPDATE admins SET remaining_order_slots = daily_order_limit WHERE role IN ('seller', 'courier')",
  ).run();
}
