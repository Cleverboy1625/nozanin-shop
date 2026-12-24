import { Hono } from "hono";
import { getAdminRow, getOptionalUser, isConfiguredAdmin, requireUser } from "../lib/auth";
import { getOrCreateStoreSettings, hydrateProducts, nowIso } from "../lib/db-helpers";
import { sendTelegramMessage } from "../lib/telegram";
import type { AdminRow, AppEnv, AppVariables, ProductRow } from "../lib/types";

export const chatRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

interface ChatThreadRow {
  id: string;
  buyer_telegram_id: number;
  buyer_name: string | null;
  seller_id: string;
  product_id: string | null;
  last_message: string | null;
  last_sender_role: string | null;
  last_message_at: string;
  buyer_unread: number;
  seller_unread: number;
  created_at: string;
}

interface ChatMessageRow {
  id: string;
  thread_id: string;
  sender_role: string;
  sender_telegram_id: number;
  sender_name: string | null;
  product_id: string | null;
  text: string;
  is_read: number;
  created_at: string;
}

function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sellerName(s: Pick<AdminRow, "full_name" | "telegram_user_id">): string {
  return (s.full_name || "").trim() || `Sotuvchi #${s.telegram_user_id}`;
}

async function resolveDefaultSeller(db: D1Database, env: AppEnv): Promise<AdminRow | null> {
  const firstAdmin = await db
    .prepare("SELECT * FROM admins WHERE role = 'admin' ORDER BY added_at ASC LIMIT 1")
    .first<AdminRow>();
  if (firstAdmin) return firstAdmin;
  const anyStaff = await db
    .prepare("SELECT * FROM admins WHERE role != 'courier' ORDER BY added_at ASC LIMIT 1")
    .first<AdminRow>();
  if (anyStaff) return anyStaff;
  const adminIds = String(env.ADMIN_TELEGRAM_IDS || "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (adminIds.length) {
    const id = crypto.randomUUID();
    await db
      .prepare(
        "INSERT OR IGNORE INTO admins (id, telegram_user_id, full_name, role, orders_enabled) VALUES (?, ?, 'Saroy Savdo', 'admin', 1)",
      )
      .bind(id, adminIds[0])
      .run();
    return await db.prepare("SELECT * FROM admins WHERE telegram_user_id = ?").bind(adminIds[0]).first<AdminRow>();
  }
  return null;
}

// Public Seller Storefront: seller info + ONLY that seller's products
chatRoutes.get("/sellers/:sellerId", async (c) => {
  const viewer = await getOptionalUser(c);
  const rawId = c.req.param("sellerId");
  let seller: AdminRow | null = null;
  if (rawId === "store" || rawId === "default") {
    seller = await resolveDefaultSeller(c.env.DB, c.env);
  } else {
    seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(rawId).first<AdminRow>();
  }

  const settings = await getOrCreateStoreSettings(c.env.DB);
  if (!seller) {
    return c.json({ detail: "Sotuvchi topilmadi" }, 404);
  }

  const prodRows =
    rawId === "store" || rawId === "default"
      ? await c.env.DB.prepare(
          "SELECT * FROM products WHERE seller_id IS NULL OR seller_id = ? ORDER BY created_at DESC",
        )
          .bind(seller.id)
          .all<ProductRow>()
      : await c.env.DB.prepare("SELECT * FROM products WHERE seller_id = ? ORDER BY created_at DESC")
          .bind(seller.id)
          .all<ProductRow>();

  const hydrated = await hydrateProducts(c.env.DB, prodRows.results || [], viewer?.id ?? null);
  const rated = hydrated.filter((p) => p.rating_count > 0);
  const avgRating = rated.length
    ? Math.round((rated.reduce((s, p) => s + p.rating, 0) / rated.length) * 10) / 10
    : 4.9;
  const totalRatings = hydrated.reduce((s, p) => s + p.rating_count, 0);

  return c.json({
    seller: {
      id: seller.id,
      name: sellerName(seller),
      role: seller.role,
      avatar_url: seller.avatar_url || null,
      phone: seller.phone || settings.phone || null,
      address: seller.address || settings.city || "Toshkent",
      is_frozen: Boolean(seller.is_frozen),
      rating: avgRating,
      rating_count: totalRatings,
      products_count: hydrated.length,
    },
    products: hydrated,
  });
});

// List threads for current user (as buyer AND as seller/admin if staff)
chatRoutes.get("/threads", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const staff = await getAdminRow(c.env.DB, user.id);
  const isAdmin = isConfiguredAdmin(c.env, user.id) || staff?.role === "admin";
  const scope = c.req.query("scope") || "auto"; // buyer | seller | all | auto

  let threadsRes;
  if (scope === "seller" || (scope === "auto" && (staff?.role === "seller" || isAdmin))) {
    if (isAdmin) {
      threadsRes = await c.env.DB.prepare(
        "SELECT * FROM chat_threads ORDER BY last_message_at DESC LIMIT 60",
      ).all<ChatThreadRow>();
    } else if (staff) {
      threadsRes = await c.env.DB.prepare(
        "SELECT * FROM chat_threads WHERE seller_id = ? ORDER BY last_message_at DESC LIMIT 60",
      )
        .bind(staff.id)
        .all<ChatThreadRow>();
    } else {
      threadsRes = { results: [] as ChatThreadRow[] };
    }
  } else {
    threadsRes = await c.env.DB.prepare(
      "SELECT * FROM chat_threads WHERE buyer_telegram_id = ? ORDER BY last_message_at DESC LIMIT 60",
    )
      .bind(user.id)
      .all<ChatThreadRow>();
  }

  const rows = threadsRes.results || [];
  if (!rows.length) return c.json({ threads: [], unread_total: 0 });

  const sellerIds = [...new Set(rows.map((r) => r.seller_id))];
  const buyerIds = [...new Set(rows.map((r) => r.buyer_telegram_id))];
  const prodIds = [...new Set(rows.map((r) => r.product_id).filter(Boolean) as string[])];

  const [sellersRes, buyersRes, prodsRes] = await Promise.all([
    c.env.DB.prepare(`SELECT id, full_name, telegram_user_id, avatar_url FROM admins WHERE id IN (${sellerIds.map(() => "?").join(",")})`)
      .bind(...sellerIds)
      .all<Pick<AdminRow, "id" | "full_name" | "telegram_user_id" | "avatar_url">>(),
    c.env.DB.prepare(`SELECT telegram_user_id, first_name, last_name, avatar_url FROM shop_users WHERE telegram_user_id IN (${buyerIds.map(() => "?").join(",")})`)
      .bind(...buyerIds)
      .all<{ telegram_user_id: number; first_name: string | null; last_name: string | null; avatar_url: string | null }>(),
    prodIds.length
      ? c.env.DB.prepare(`SELECT id, name, image_url, emoji FROM products WHERE id IN (${prodIds.map(() => "?").join(",")})`)
          .bind(...prodIds)
          .all<{ id: string; name: string; image_url: string | null; emoji: string }>()
      : Promise.resolve({ results: [] as Array<{ id: string; name: string; image_url: string | null; emoji: string }> }),
  ]);

  const sMap = new Map((sellersRes.results || []).map((s) => [s.id, s]));
  const bMap = new Map((buyersRes.results || []).map((b) => [b.telegram_user_id, b]));
  const pMap = new Map((prodsRes.results || []).map((p) => [p.id, p]));

  const isSellerView = scope === "seller" || (scope === "auto" && (staff?.role === "seller" || isAdmin));
  let unreadTotal = 0;

  const threads = rows.map((t) => {
    const s = sMap.get(t.seller_id);
    const b = bMap.get(t.buyer_telegram_id);
    const p = t.product_id ? pMap.get(t.product_id) : null;
    const unread = isSellerView ? Number(t.seller_unread || 0) : Number(t.buyer_unread || 0);
    unreadTotal += unread;
    const buyerFull = [b?.first_name, b?.last_name].filter(Boolean).join(" ").trim() || t.buyer_name || `Mijoz #${t.buyer_telegram_id}`;
    return {
      ...t,
      seller_name: s ? sellerName(s as AdminRow) : "Sotuvchi",
      seller_avatar: s?.avatar_url || null,
      buyer_name: buyerFull,
      buyer_avatar: b?.avatar_url || null,
      product: p || null,
      unread,
    };
  });

  return c.json({ threads, unread_total: unreadTotal });
});

// Start or get an existing thread between buyer and seller (optionally sending first message)
chatRoutes.post("/threads", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const body = (await c.req.json().catch(() => ({}))) as {
    seller_id?: string | null;
    product_id?: string | null;
    text?: string;
  };

  let seller: AdminRow | null = null;
  if (body.seller_id && body.seller_id !== "store" && body.seller_id !== "default") {
    seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(body.seller_id).first<AdminRow>();
  }
  if (!seller && body.product_id) {
    const prod = await c.env.DB.prepare("SELECT seller_id FROM products WHERE id = ?")
      .bind(body.product_id)
      .first<{ seller_id: string | null }>();
    if (prod?.seller_id) {
      seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(prod.seller_id).first<AdminRow>();
    }
  }
  if (!seller) {
    seller = await resolveDefaultSeller(c.env.DB, c.env);
  }
  if (!seller) {
    return c.json({ detail: "Sotuvchi topilmadi" }, 404);
  }

  const buyerName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || `Mijoz #${user.id}`;
  const ts = nowIso();

  let thread = await c.env.DB.prepare(
    "SELECT * FROM chat_threads WHERE buyer_telegram_id = ? AND seller_id = ?",
  )
    .bind(user.id, seller.id)
    .first<ChatThreadRow>();

  if (!thread) {
    const tid = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO chat_threads (id, buyer_telegram_id, buyer_name, seller_id, product_id, last_message_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(tid, user.id, buyerName, seller.id, body.product_id || null, ts, ts)
      .run();
    thread = (await c.env.DB.prepare("SELECT * FROM chat_threads WHERE id = ?").bind(tid).first<ChatThreadRow>())!;
  } else if (body.product_id && thread.product_id !== body.product_id) {
    await c.env.DB.prepare("UPDATE chat_threads SET product_id = ?, buyer_name = ? WHERE id = ?")
      .bind(body.product_id, buyerName, thread.id)
      .run();
    thread.product_id = body.product_id;
  }

  let initialMsg: ChatMessageRow | null = null;
  const text = String(body.text || "").trim();
  if (text) {
    const mid = crypto.randomUUID();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO chat_messages (id, thread_id, sender_role, sender_telegram_id, sender_name, product_id, text, created_at)
         VALUES (?, ?, 'buyer', ?, ?, ?, ?, ?)`,
      ).bind(mid, thread.id, user.id, buyerName, body.product_id || null, text.slice(0, 2000), ts),
      c.env.DB.prepare(
        `UPDATE chat_threads
         SET last_message = ?, last_sender_role = 'buyer', last_message_at = ?, seller_unread = seller_unread + 1, buyer_name = ?
         WHERE id = ?`,
      ).bind(text.slice(0, 200), ts, buyerName, thread.id),
    ]);
    initialMsg = await c.env.DB.prepare("SELECT * FROM chat_messages WHERE id = ?").bind(mid).first<ChatMessageRow>();

    // Push instant Telegram notification to seller
    const webappUrl = c.env.WEBAPP_URL || new URL(c.req.url).origin;
    const notice =
      `💬 <b>Yangi xabar (mijozdan)</b>\n` +
      `👤 <b>${escapeHtml(buyerName)}</b>:\n` +
      `«${escapeHtml(text.slice(0, 400))}»\n\n` +
      `Ilova ichida «💬 Mijozlar chatlari» bo‘limidan javob qaytaring.`;
    c.executionCtx.waitUntil(
      sendTelegramMessage(c.env, seller.telegram_user_id, notice, {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "💬 Ilovada javob yozish", web_app: { url: webappUrl } }]] },
      }),
    );
  }

  return c.json({
    thread: {
      ...thread,
      seller_name: sellerName(seller),
      seller_avatar: seller.avatar_url || null,
    },
    message: initialMsg,
  });
});

// Get thread messages & mark read
chatRoutes.get("/threads/:threadId/messages", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const threadId = c.req.param("threadId");
  const thread = await c.env.DB.prepare("SELECT * FROM chat_threads WHERE id = ?").bind(threadId).first<ChatThreadRow>();
  if (!thread) return c.json({ detail: "Suhbat topilmadi" }, 404);

  const staff = await getAdminRow(c.env.DB, user.id);
  const isAdmin = isConfiguredAdmin(c.env, user.id) || staff?.role === "admin";
  const isSellerOwner = staff?.id === thread.seller_id;
  const isBuyerOwner = thread.buyer_telegram_id === user.id;

  if (!isBuyerOwner && !isSellerOwner && !isAdmin) {
    return c.json({ detail: "Bu suhbatni ko‘rishga ruxsat yo‘q" }, 403);
  }

  const viewerIsSeller = (isSellerOwner || isAdmin) && !isBuyerOwner;
  await c.env.DB.prepare(
    viewerIsSeller
      ? "UPDATE chat_threads SET seller_unread = 0 WHERE id = ?"
      : "UPDATE chat_threads SET buyer_unread = 0 WHERE id = ?",
  )
    .bind(thread.id)
    .run();

  const [msgsRes, sellerRow, prodRow] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 100")
      .bind(thread.id)
      .all<ChatMessageRow>(),
    c.env.DB.prepare("SELECT id, full_name, telegram_user_id, avatar_url FROM admins WHERE id = ?")
      .bind(thread.seller_id)
      .first<Pick<AdminRow, "id" | "full_name" | "telegram_user_id" | "avatar_url">>(),
    thread.product_id
      ? c.env.DB.prepare("SELECT id, name, image_url, emoji FROM products WHERE id = ?")
          .bind(thread.product_id)
          .first<{ id: string; name: string; image_url: string | null; emoji: string }>()
      : Promise.resolve(null),
  ]);

  return c.json({
    thread: {
      ...thread,
      seller_name: sellerRow ? sellerName(sellerRow as AdminRow) : "Sotuvchi",
      seller_avatar: sellerRow?.avatar_url || null,
      product: prodRow || null,
    },
    viewer_role: viewerIsSeller ? "seller" : "buyer",
    messages: msgsRes.results || [],
  });
});

// Send a message inside an existing thread (Buyer OR Seller/Admin)
chatRoutes.post("/threads/:threadId/messages", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const threadId = c.req.param("threadId");
  const thread = await c.env.DB.prepare("SELECT * FROM chat_threads WHERE id = ?").bind(threadId).first<ChatThreadRow>();
  if (!thread) return c.json({ detail: "Suhbat topilmadi" }, 404);

  const staff = await getAdminRow(c.env.DB, user.id);
  const isAdmin = isConfiguredAdmin(c.env, user.id) || staff?.role === "admin";
  const isSellerOwner = staff?.id === thread.seller_id;
  const isBuyerOwner = thread.buyer_telegram_id === user.id;

  if (!isBuyerOwner && !isSellerOwner && !isAdmin) {
    return c.json({ detail: "Xabar yuborishga ruxsat yo‘q" }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as { text?: string; product_id?: string | null; as_role?: string };
  const text = String(body.text || "").trim();
  if (!text) return c.json({ detail: "Xabar matnini yozing" }, 422);

  // Determine sender role (if same user tests both sides, allow explicit as_role when authorized)
  let senderRole: "buyer" | "seller" = "buyer";
  if ((isSellerOwner || isAdmin) && (body.as_role === "seller" || !isBuyerOwner)) {
    senderRole = "seller";
  }

  const sellerRow = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(thread.seller_id).first<AdminRow>();
  const senderName =
    senderRole === "seller"
      ? (sellerRow ? sellerName(sellerRow) : "Sotuvchi")
      : [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || `Mijoz #${user.id}`;

  const ts = nowIso();
  const mid = crypto.randomUUID();
  const nextProdId = body.product_id !== undefined ? body.product_id : thread.product_id;

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO chat_messages (id, thread_id, sender_role, sender_telegram_id, sender_name, product_id, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(mid, thread.id, senderRole, user.id, senderName, nextProdId || null, text.slice(0, 2000), ts),
    c.env.DB.prepare(
      senderRole === "buyer"
        ? `UPDATE chat_threads SET last_message = ?, last_sender_role = 'buyer', last_message_at = ?, seller_unread = seller_unread + 1, product_id = ? WHERE id = ?`
        : `UPDATE chat_threads SET last_message = ?, last_sender_role = 'seller', last_message_at = ?, buyer_unread = buyer_unread + 1, product_id = ? WHERE id = ?`,
    ).bind(text.slice(0, 200), ts, nextProdId || null, thread.id),
  ]);

  const saved = (await c.env.DB.prepare("SELECT * FROM chat_messages WHERE id = ?").bind(mid).first<ChatMessageRow>())!;
  const webappUrl = c.env.WEBAPP_URL || new URL(c.req.url).origin;

  if (senderRole === "buyer" && sellerRow && sellerRow.telegram_user_id !== user.id) {
    const notice =
      `💬 <b>Yangi xabar (mijozdan)</b>\n` +
      `👤 <b>${escapeHtml(senderName)}</b>:\n` +
      `«${escapeHtml(text.slice(0, 400))}»`;
    c.executionCtx.waitUntil(
      sendTelegramMessage(c.env, sellerRow.telegram_user_id, notice, {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "💬 Ilovada javob yozish", web_app: { url: webappUrl } }]] },
      }),
    );
  } else if (senderRole === "seller" && thread.buyer_telegram_id !== user.id) {
    const notice =
      `💬 <b>Sotuvchi javob qaytardi</b>\n` +
      `🏪 <b>${escapeHtml(senderName)}</b>:\n` +
      `«${escapeHtml(text.slice(0, 400))}»`;
    c.executionCtx.waitUntil(
      sendTelegramMessage(c.env, thread.buyer_telegram_id, notice, {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "💬 Chatni ochish", web_app: { url: webappUrl } }]] },
      }),
    );
  }

  return c.json({ ok: true, message: saved }, 201);
});
