import { Hono } from "hono";
import { getAdminRow, requireAdmin, requireUser } from "../lib/auth";
import {
  loadStoredImageBytes,
  parseChatTargets,
  tgApi,
  tgSendPhotoMultipart,
} from "../lib/telegram";
import type { AdminRow, AppEnv, AppVariables, StoreSettingsRow } from "../lib/types";

export const adsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

export interface SellerAdRow {
  id: string;
  seller_id: string;
  title: string;
  body_text: string;
  image_url: string | null;
  cta_text: string;
  cta_url: string | null;
  is_active: number;
  sent_count: number;
  last_sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdExchangeLogRow {
  id: string;
  ad_id: string;
  ad_title: string;
  source_seller_id: string;
  source_seller_name: string | null;
  target_seller_id: string;
  target_seller_name: string | null;
  target_chat_id: string;
  mode: string;
  status: string;
  error_message: string | null;
  sent_by_telegram_id: number | null;
  created_at: string;
}

export type ExchangeMode = "opt_in" | "selected" | "all";

export interface PlannedDelivery {
  ad_id: string;
  ad_title: string;
  ad_body_text: string;
  ad_image_url: string | null;
  ad_cta_text: string;
  ad_cta_url: string | null;
  source_seller_id: string;
  source_seller_name: string;
  target_seller_id: string;
  target_seller_name: string;
  target_chat_id: string;
}

export interface ExchangePlanResult {
  mode: ExchangeMode;
  deliveries: PlannedDelivery[];
  skipped: Array<{ seller_id: string; seller_name: string; reason: string }>;
}

function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sellerLabel(s: Pick<AdminRow, "full_name" | "telegram_user_id">): string {
  return (s.full_name || "").trim() || `Sotuvchi #${s.telegram_user_id}`;
}

/**
 * Pure deterministic cross-seller ad matching planner.
 * Guarantees:
 *  1) A seller NEVER receives their own ad (`ad.seller_id !== target.id`).
 *  2) A target chat belonging to the ad's own seller is NEVER sent that seller's ad.
 *  3) In `opt_in` mode, ONLY sellers with `ad_exchange_opt_in = 1` receive ads.
 *  4) In `selected` mode, ONLY sellers explicitly checked in `targetSellerIds` receive ads.
 *  5) In `all` mode (Admin override), ALL non-frozen sellers with a channel participate.
 */
export function buildExchangePlan(params: {
  mode: ExchangeMode;
  sellers: AdminRow[];
  ads: SellerAdRow[];
  adId?: string | null;
  targetSellerIds?: string[];
  sourceSellerIds?: string[];
  includeFrozen?: boolean;
}): ExchangePlanResult {
  const { mode, sellers, ads, adId, targetSellerIds, sourceSellerIds, includeFrozen = false } = params;

  const staffById = new Map<string, AdminRow>(sellers.map((s) => [s.id, s]));
  const eligibleStaff = sellers.filter((s) => s.role !== "courier" && (includeFrozen || !s.is_frozen));

  const targetSet =
    Array.isArray(targetSellerIds) && targetSellerIds.length > 0 ? new Set(targetSellerIds.map(String)) : null;
  const sourceSet =
    Array.isArray(sourceSellerIds) && sourceSellerIds.length > 0 ? new Set(sourceSellerIds.map(String)) : null;

  const skipped: Array<{ seller_id: string; seller_name: string; reason: string }> = [];

  // 1. Determine target recipients (channels/groups that will RECEIVE other sellers' ads)
  const targetSellers: AdminRow[] = [];
  for (const s of eligibleStaff) {
    const chats = parseChatTargets(s.channel_id);
    if (mode === "opt_in") {
      if (!s.ad_exchange_opt_in) {
        skipped.push({ seller_id: s.id, seller_name: sellerLabel(s), reason: "Reklama almashishga rozilik yoqilmagan" });
        continue;
      }
      if (targetSet && !targetSet.has(s.id)) {
        skipped.push({ seller_id: s.id, seller_name: sellerLabel(s), reason: "Belgilash ro‘yxatida tanlanmagan" });
        continue;
      }
    } else if (mode === "selected") {
      if (!targetSet || !targetSet.has(s.id)) {
        continue;
      }
    } else {
      // mode === "all": Admin override — optional subset if targetSet explicitly passed, else all
      if (targetSet && !targetSet.has(s.id)) {
        continue;
      }
    }

    if (chats.length === 0) {
      skipped.push({ seller_id: s.id, seller_name: sellerLabel(s), reason: "Kanal yoki guruh ulanmagan" });
      continue;
    }
    targetSellers.push(s);
  }

  // 2. Determine candidate active ads
  let candidateAds: SellerAdRow[] = [];
  if (adId) {
    const found = ads.find((a) => a.id === adId);
    if (found) {
      candidateAds = [found];
    }
  } else {
    candidateAds = ads
      .filter((a) => {
        if (!a.is_active) return false;
        const owner = staffById.get(a.seller_id);
        if (!owner) return false;
        if (!includeFrozen && owner.is_frozen) return false;
        if (sourceSet && !sourceSet.has(a.seller_id)) return false;
        // In opt_in mode without explicit sourceSellerIds, prioritize consenting sellers' ads
        if (mode === "opt_in" && !sourceSet && !owner.ad_exchange_opt_in) return false;
        return true;
      })
      .sort((a, b) => (a.sent_count - b.sent_count) || a.created_at.localeCompare(b.created_at));
  }

  // 3. Match each target seller's channel(s) to ANOTHER seller's ad
  const deliveries: PlannedDelivery[] = [];
  const usedCounts = new Map<string, number>();
  const seenChatAdPairs = new Set<string>();

  for (const target of targetSellers) {
    const targetChats = parseChatTargets(target.channel_id);
    // Filter candidate ads that strictly DO NOT belong to `target`
    const foreignAds = candidateAds
      .filter((a) => a.seller_id !== target.id)
      .sort((a, b) => {
        const ua = (usedCounts.get(a.id) || 0) + a.sent_count;
        const ub = (usedCounts.get(b.id) || 0) + b.sent_count;
        return ua - ub || a.created_at.localeCompare(b.created_at);
      });

    if (foreignAds.length === 0) {
      skipped.push({
        seller_id: target.id,
        seller_name: sellerLabel(target),
        reason: "Boshqa sotuvchining faol reklamasi topilmadi (o‘z reklamasi yuborilmaydi)",
      });
      continue;
    }

    let deliveredForTarget = false;
    for (const chatId of targetChats) {
      const chatKey = chatId.toLowerCase();
      // Pick first foreign ad whose owner does NOT also own this exact chat target
      const chosen = foreignAds.find((ad) => {
        const owner = staffById.get(ad.seller_id);
        const ownerChats = new Set(parseChatTargets(owner?.channel_id).map((x) => x.toLowerCase()));
        if (ownerChats.has(chatKey)) return false;
        if (seenChatAdPairs.has(`${chatKey}::${ad.id}`)) return false;
        return true;
      });

      if (!chosen) continue;
      const owner = staffById.get(chosen.seller_id);
      seenChatAdPairs.add(`${chatKey}::${chosen.id}`);
      usedCounts.set(chosen.id, (usedCounts.get(chosen.id) || 0) + 1);
      deliveredForTarget = true;
      deliveries.push({
        ad_id: chosen.id,
        ad_title: chosen.title,
        ad_body_text: chosen.body_text,
        ad_image_url: chosen.image_url,
        ad_cta_text: chosen.cta_text || "🛍 Do‘konni ko‘rish",
        ad_cta_url: chosen.cta_url,
        source_seller_id: chosen.seller_id,
        source_seller_name: owner ? sellerLabel(owner) : "Sotuvchi",
        target_seller_id: target.id,
        target_seller_name: sellerLabel(target),
        target_chat_id: chatId,
      });
    }

    if (!deliveredForTarget) {
      skipped.push({
        seller_id: target.id,
        seller_name: sellerLabel(target),
        reason: "Bu kanal reklama egasining o‘z kanali bilan bir xil",
      });
    }
  }

  return { mode, deliveries, skipped };
}

function formatAdCaption(delivery: PlannedDelivery, storeName: string): string {
  const title = escapeHtml(delivery.ad_title);
  const body = escapeHtml(delivery.ad_body_text);
  const partner = escapeHtml(delivery.source_seller_name);
  const store = escapeHtml(storeName);
  return (
    `📢 <b>${title}</b>\n\n` +
    `${body}\n\n` +
    `🏪 <b>Hamkor do‘kon:</b> ${partner}\n` +
    `✨ <i>${store} — Hamkorlar tavsiyasi</i>`
  );
}

async function resolveDefaultCtaUrl(env: AppEnv, originUrl: string): Promise<string> {
  const settings = await env.DB.prepare("SELECT telegram_username FROM store_settings WHERE id = 'default'")
    .first<Pick<StoreSettingsRow, "telegram_username">>();
  const tgUser = (settings?.telegram_username || "").replace(/^@/, "").trim();
  if (tgUser) return `https://t.me/${tgUser}`;
  return env.WEBAPP_URL || originUrl;
}

async function dispatchSingleAdToChat(
  env: AppEnv,
  delivery: PlannedDelivery,
  storeName: string,
  defaultCtaUrl: string,
  originUrl: string,
): Promise<{ ok: boolean; error?: string }> {
  const caption = formatAdCaption(delivery, storeName);
  const btnText = (delivery.ad_cta_text || "🛍 Do‘konni ko‘rish").trim();
  const rawUrl = (delivery.ad_cta_url || "").trim();
  const btnUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : defaultCtaUrl;
  const replyMarkup = btnUrl
    ? { inline_keyboard: [[{ text: btnText, url: btnUrl }]] }
    : undefined;

  if (delivery.ad_image_url) {
    const stored = await loadStoredImageBytes(env, delivery.ad_image_url, originUrl);
    if (stored) {
      const pr = await tgSendPhotoMultipart(
        env.BOT_TOKEN,
        delivery.target_chat_id,
        stored.bytes,
        stored.filename,
        stored.contentType,
        caption.slice(0, 1020),
        { parse_mode: "HTML", ...(replyMarkup ? { reply_markup: replyMarkup } : {}) },
      );
      if (pr.ok) return { ok: true };
      return { ok: false, error: pr.description || `HTTP ${pr.status}` };
    }
    if (/^https?:\/\//i.test(delivery.ad_image_url)) {
      const pr = await tgApi(env.BOT_TOKEN, "sendPhoto", {
        chat_id: delivery.target_chat_id,
        photo: delivery.ad_image_url,
        caption: caption.slice(0, 1020),
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      if (pr.ok) return { ok: true };
      return { ok: false, error: pr.description || `HTTP ${pr.status}` };
    }
  }

  const mr = await tgApi(env.BOT_TOKEN, "sendMessage", {
    chat_id: delivery.target_chat_id,
    text: caption,
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  return mr.ok ? { ok: true } : { ok: false, error: mr.description || `HTTP ${mr.status}` };
}

// GET /api/ads — Admin overview: all seller ads, seller consent list, and exchange logs
adsRoutes.get("", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;

  const [adsRes, staffRes, logsRes] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM seller_ads ORDER BY created_at DESC").all<SellerAdRow>(),
    c.env.DB.prepare("SELECT * FROM admins WHERE role != 'courier' ORDER BY added_at ASC").all<AdminRow>(),
    c.env.DB.prepare("SELECT * FROM ad_exchange_logs ORDER BY created_at DESC LIMIT 30").all<AdExchangeLogRow>(),
  ]);

  const sellers = staffRes.results || [];
  const ads = adsRes.results || [];
  const sellerMap = new Map(sellers.map((s) => [s.id, s]));

  const adCounts = new Map<string, { total: number; active: number }>();
  for (const a of ads) {
    const cur = adCounts.get(a.seller_id) || { total: 0, active: 0 };
    cur.total++;
    if (a.is_active) cur.active++;
    adCounts.set(a.seller_id, cur);
  }

  return c.json({
    ads: ads.map((a) => {
      const owner = sellerMap.get(a.seller_id);
      return {
        ...a,
        is_active: Boolean(a.is_active),
        seller_name: owner ? sellerLabel(owner) : "Sotuvchi",
        seller_channel_id: owner?.channel_id || null,
        seller_opt_in: Boolean(owner?.ad_exchange_opt_in),
        seller_is_frozen: Boolean(owner?.is_frozen),
      };
    }),
    sellers: sellers.map((s) => ({
      id: s.id,
      telegram_user_id: s.telegram_user_id,
      full_name: sellerLabel(s),
      role: s.role,
      channel_id: s.channel_id || null,
      channels: parseChatTargets(s.channel_id),
      ad_exchange_opt_in: Boolean(s.ad_exchange_opt_in),
      is_frozen: Boolean(s.is_frozen),
      ads_count: adCounts.get(s.id)?.total || 0,
      active_ads_count: adCounts.get(s.id)?.active || 0,
    })),
    logs: logsRes.results || [],
  });
});

// POST /api/ads — Create a new ad for any seller (Admin)
adsRoutes.post("", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;

  const body = (await c.req.json().catch(() => ({}))) as {
    seller_id?: string;
    title?: string;
    body_text?: string;
    image_url?: string | null;
    cta_text?: string;
    cta_url?: string | null;
    is_active?: boolean;
  };

  const sellerId = String(body.seller_id || "").trim();
  const title = String(body.title || "").trim();
  const bodyText = String(body.body_text || "").trim();
  if (!sellerId) return c.json({ detail: "Sotuvchini tanlang" }, 422);
  if (!title) return c.json({ detail: "Reklama sarlavhasini kiriting" }, 422);
  if (!bodyText) return c.json({ detail: "Reklama matnini kiriting" }, 422);

  const seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(sellerId).first<AdminRow>();
  if (!seller) return c.json({ detail: "Sotuvchi topilmadi" }, 404);

  const id = crypto.randomUUID();
  const imageUrl = typeof body.image_url === "string" && body.image_url.trim() ? body.image_url.trim() : null;
  const ctaText = typeof body.cta_text === "string" && body.cta_text.trim() ? body.cta_text.trim() : "🛍 Do‘konni ko‘rish";
  const ctaUrl = typeof body.cta_url === "string" && body.cta_url.trim() ? body.cta_url.trim() : null;
  const isActive = body.is_active === false ? 0 : 1;

  await c.env.DB.prepare(
    `INSERT INTO seller_ads (id, seller_id, title, body_text, image_url, cta_text, cta_url, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, seller.id, title, bodyText, imageUrl, ctaText, ctaUrl, isActive)
    .run();

  const created = (await c.env.DB.prepare("SELECT * FROM seller_ads WHERE id = ?").bind(id).first<SellerAdRow>())!;
  return c.json(
    {
      ...created,
      is_active: Boolean(created.is_active),
      seller_name: sellerLabel(seller),
      seller_channel_id: seller.channel_id || null,
      seller_opt_in: Boolean(seller.ad_exchange_opt_in),
    },
    201,
  );
});

// PATCH /api/ads/:adId — Update an ad (Admin)
adsRoutes.patch("/:adId", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;

  const adId = c.req.param("adId");
  const existing = await c.env.DB.prepare("SELECT * FROM seller_ads WHERE id = ?").bind(adId).first<SellerAdRow>();
  if (!existing) return c.json({ detail: "Reklama topilmadi" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as {
    seller_id?: string;
    title?: string;
    body_text?: string;
    image_url?: string | null;
    cta_text?: string;
    cta_url?: string | null;
    is_active?: boolean;
  };

  let nextSellerId = existing.seller_id;
  if (typeof body.seller_id === "string" && body.seller_id.trim()) {
    const targetSeller = await c.env.DB.prepare("SELECT id FROM admins WHERE id = ?")
      .bind(body.seller_id.trim())
      .first<{ id: string }>();
    if (!targetSeller) return c.json({ detail: "Sotuvchi topilmadi" }, 404);
    nextSellerId = targetSeller.id;
  }

  const nextTitle = typeof body.title === "string" ? body.title.trim() || existing.title : existing.title;
  const nextBody = typeof body.body_text === "string" ? body.body_text.trim() || existing.body_text : existing.body_text;
  const nextImg = body.image_url !== undefined ? (body.image_url?.trim() || null) : existing.image_url;
  const nextCtaText = typeof body.cta_text === "string" ? body.cta_text.trim() || existing.cta_text : existing.cta_text;
  const nextCtaUrl = body.cta_url !== undefined ? (body.cta_url?.trim() || null) : existing.cta_url;
  const nextActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : existing.is_active;

  await c.env.DB.prepare(
    `UPDATE seller_ads
     SET seller_id = ?, title = ?, body_text = ?, image_url = ?, cta_text = ?, cta_url = ?, is_active = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ?`,
  )
    .bind(nextSellerId, nextTitle, nextBody, nextImg, nextCtaText, nextCtaUrl, nextActive, adId)
    .run();

  const updated = (await c.env.DB.prepare("SELECT * FROM seller_ads WHERE id = ?").bind(adId).first<SellerAdRow>())!;
  return c.json({ ...updated, is_active: Boolean(updated.is_active) });
});

// DELETE /api/ads/:adId — Delete an ad (Admin)
adsRoutes.delete("/:adId", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const adId = c.req.param("adId");
  const existing = await c.env.DB.prepare("SELECT id FROM seller_ads WHERE id = ?").bind(adId).first<{ id: string }>();
  if (!existing) return c.json({ detail: "Reklama topilmadi" }, 404);
  await c.env.DB.prepare("DELETE FROM seller_ads WHERE id = ?").bind(adId).run();
  return c.json({ ok: true });
});

// PATCH /api/ads/sellers/:sellerId/consent — Toggle opt-in consent and/or channel (Admin OR self Seller)
adsRoutes.patch("/sellers/:sellerId/consent", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const sellerId = c.req.param("sellerId");
  const target = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(sellerId).first<AdminRow>();
  if (!target) return c.json({ detail: "Sotuvchi topilmadi" }, 404);

  const actorRow = await getAdminRow(c.env.DB, user.id);
  const isAdminActor = actorRow?.role === "admin";
  const isSelf = target.telegram_user_id === user.id;
  if (!isAdminActor && !isSelf) {
    return c.json({ detail: "Ruxsat yo‘q" }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as {
    ad_exchange_opt_in?: boolean;
    channel_id?: string | null;
  };

  const nextOptIn =
    body.ad_exchange_opt_in !== undefined ? (body.ad_exchange_opt_in ? 1 : 0) : target.ad_exchange_opt_in ? 1 : 0;
  const nextChannel =
    body.channel_id !== undefined ? (typeof body.channel_id === "string" ? body.channel_id.trim() || null : null) : target.channel_id;

  await c.env.DB.prepare("UPDATE admins SET ad_exchange_opt_in = ?, channel_id = ? WHERE id = ?")
    .bind(nextOptIn, nextChannel, target.id)
    .run();

  return c.json({
    ok: true,
    id: target.id,
    full_name: sellerLabel(target),
    ad_exchange_opt_in: Boolean(nextOptIn),
    channel_id: nextChannel,
    channels: parseChatTargets(nextChannel),
  });
});

// POST /api/ads/exchange/plan — Dry-run preview of cross-seller ad matching
adsRoutes.post("/exchange/plan", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;

  const body = (await c.req.json().catch(() => ({}))) as {
    mode?: ExchangeMode;
    ad_id?: string | null;
    target_seller_ids?: string[];
    source_seller_ids?: string[];
    include_frozen?: boolean;
  };
  const mode: ExchangeMode = body.mode === "all" || body.mode === "selected" ? body.mode : "opt_in";

  const [staffRes, adsRes] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM admins WHERE role != 'courier' ORDER BY added_at ASC").all<AdminRow>(),
    c.env.DB.prepare("SELECT * FROM seller_ads ORDER BY created_at ASC").all<SellerAdRow>(),
  ]);

  const plan = buildExchangePlan({
    mode,
    sellers: staffRes.results || [],
    ads: adsRes.results || [],
    adId: body.ad_id || null,
    targetSellerIds: body.target_seller_ids,
    sourceSellerIds: body.source_seller_ids,
    includeFrozen: Boolean(body.include_frozen),
  });

  return c.json({
    ok: true,
    mode: plan.mode,
    total_planned: plan.deliveries.length,
    deliveries: plan.deliveries,
    skipped: plan.skipped,
  });
});

// POST /api/ads/exchange/run — Execute cross-seller ad exchange dispatch to Telegram channels/groups
adsRoutes.post("/exchange/run", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;

  const body = (await c.req.json().catch(() => ({}))) as {
    mode?: ExchangeMode;
    ad_id?: string | null;
    target_seller_ids?: string[];
    source_seller_ids?: string[];
    include_frozen?: boolean;
  };
  const mode: ExchangeMode = body.mode === "all" || body.mode === "selected" ? body.mode : "opt_in";

  const [staffRes, adsRes, settingsRow] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM admins WHERE role != 'courier' ORDER BY added_at ASC").all<AdminRow>(),
    c.env.DB.prepare("SELECT * FROM seller_ads ORDER BY created_at ASC").all<SellerAdRow>(),
    c.env.DB.prepare("SELECT store_name FROM store_settings WHERE id = 'default'").first<{ store_name: string }>(),
  ]);

  const plan = buildExchangePlan({
    mode,
    sellers: staffRes.results || [],
    ads: adsRes.results || [],
    adId: body.ad_id || null,
    targetSellerIds: body.target_seller_ids,
    sourceSellerIds: body.source_seller_ids,
    includeFrozen: Boolean(body.include_frozen),
  });

  if (plan.deliveries.length === 0) {
    return c.json(
      {
        ok: false,
        detail: "Yuborish uchun mos reklama juftligi topilmadi (kamida 2 ta kanalli sotuvchi va faol reklama kerak)",
        mode: plan.mode,
        total_planned: 0,
        sent: 0,
        failed: 0,
        deliveries: [],
        skipped: plan.skipped,
      },
      400,
    );
  }

  const originUrl = new URL(c.req.url).origin;
  const storeName = settingsRow?.store_name || "Saroy Savdo";
  const defaultCtaUrl = await resolveDefaultCtaUrl(c.env, originUrl);

  let sent = 0;
  let failed = 0;
  const results: Array<PlannedDelivery & { status: "sent" | "failed"; error?: string }> = [];

  for (const delivery of plan.deliveries) {
    const res = await dispatchSingleAdToChat(c.env, delivery, storeName, defaultCtaUrl, originUrl);
    const status = res.ok ? "sent" : "failed";
    if (res.ok) {
      sent++;
      await c.env.DB.prepare(
        `UPDATE seller_ads SET sent_count = sent_count + 1, last_sent_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
      )
        .bind(delivery.ad_id)
        .run();
    } else {
      failed++;
    }

    await c.env.DB.prepare(
      `INSERT INTO ad_exchange_logs
         (id, ad_id, ad_title, source_seller_id, source_seller_name, target_seller_id, target_seller_name, target_chat_id, mode, status, error_message, sent_by_telegram_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        delivery.ad_id,
        delivery.ad_title,
        delivery.source_seller_id,
        delivery.source_seller_name,
        delivery.target_seller_id,
        delivery.target_seller_name,
        delivery.target_chat_id,
        plan.mode,
        status,
        res.error || null,
        actor.id,
      )
      .run();

    results.push({ ...delivery, status, ...(res.error ? { error: res.error } : {}) });
  }

  return c.json({
    ok: sent > 0,
    mode: plan.mode,
    total_planned: plan.deliveries.length,
    sent,
    failed,
    deliveries: results,
    skipped: plan.skipped,
  });
});
