import { Hono } from "hono";
import { getAdminRow, isConfiguredAdmin, requireAdmin, requireUser } from "../lib/auth";
import { getTashkentDateStr, getTashkentDayUtcBounds, sendTelegramMessage } from "../lib/telegram";
import type { AdminRow, AppEnv, AppVariables } from "../lib/types";

export const adminsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

export interface StaffMetrics {
  products_count: number;
  stock_qty: number;
  total_orders: number;
  delivered_orders: number;
  active_orders: number;
  cancelled_orders: number;
  total_revenue: number;
  today_revenue: number;
  today_orders: number;
  items_sold: number;
}

function emptyMetrics(): StaffMetrics {
  return {
    products_count: 0,
    stock_qty: 0,
    total_orders: 0,
    delivered_orders: 0,
    active_orders: 0,
    cancelled_orders: 0,
    total_revenue: 0,
    today_revenue: 0,
    today_orders: 0,
    items_sold: 0,
  };
}

function formatAdminOut(env: AppEnv, staff: AdminRow, stats?: StaffMetrics) {
  const isProtected = isConfiguredAdmin(env, staff.telegram_user_id);
  const frozen = !isProtected && Boolean(staff.is_frozen);
  return {
    id: staff.id,
    telegram_user_id: staff.telegram_user_id,
    full_name: staff.full_name,
    role: staff.role,
    protected: isProtected,
    orders_enabled: Boolean(staff.orders_enabled),
    is_frozen: frozen,
    frozen_reason: frozen ? (staff.frozen_reason ?? null) : null,
    can_manage_products: staff.can_manage_products !== 0,
    can_manage_orders: staff.can_manage_orders !== 0,
    can_publish_channel: staff.can_publish_channel !== 0,
    ad_exchange_opt_in: Boolean(staff.ad_exchange_opt_in),
    avatar_url: staff.avatar_url || null,
    phone: staff.phone,
    address: staff.address,
    latitude: staff.latitude,
    longitude: staff.longitude,
    daily_order_limit: staff.daily_order_limit,
    remaining_order_slots: staff.remaining_order_slots,
    channel_id: staff.channel_id,
    added_at: staff.added_at,
    stats: stats ?? emptyMetrics(),
  };
}

async function computeAllStaffMetrics(db: D1Database, staffList: AdminRow[]): Promise<Map<string, StaffMetrics>> {
  const map = new Map<string, StaffMetrics>();
  for (const s of staffList) map.set(s.id, emptyMetrics());
  if (!staffList.length) return map;

  const { startIso, endIso } = getTashkentDayUtcBounds(getTashkentDateStr());

  const [prodRows, stockRows, sellerOrders, courierOrders, sellerItems] = await Promise.all([
    db
      .prepare("SELECT seller_id, COUNT(id) AS cnt FROM products WHERE seller_id IS NOT NULL GROUP BY seller_id")
      .all<{ seller_id: string; cnt: number }>(),
    db
      .prepare(
        `SELECT p.seller_id, COALESCE(SUM(v.stock_qty), 0) AS qty
         FROM products p LEFT JOIN variants v ON v.product_id = p.id
         WHERE p.seller_id IS NOT NULL GROUP BY p.seller_id`,
      )
      .all<{ seller_id: string; qty: number }>(),
    db
      .prepare("SELECT id, seller_id, status, total, created_at FROM orders WHERE seller_id IS NOT NULL")
      .all<{ id: string; seller_id: string; status: string; total: number; created_at: string }>(),
    db
      .prepare("SELECT id, courier_id, status, total, created_at FROM orders WHERE courier_id IS NOT NULL")
      .all<{ id: string; courier_id: string; status: string; total: number; created_at: string }>(),
    db
      .prepare(
        `SELECT o.seller_id, COALESCE(SUM(oi.qty), 0) AS sold
         FROM orders o JOIN order_items oi ON oi.order_id = o.id
         WHERE o.seller_id IS NOT NULL AND o.status != 'bekor'
         GROUP BY o.seller_id`,
      )
      .all<{ seller_id: string; sold: number }>(),
  ]);

  for (const r of prodRows.results || []) {
    const m = map.get(r.seller_id);
    if (m) m.products_count = Number(r.cnt || 0);
  }
  for (const r of stockRows.results || []) {
    const m = map.get(r.seller_id);
    if (m) m.stock_qty = Number(r.qty || 0);
  }
  for (const r of sellerItems.results || []) {
    const m = map.get(r.seller_id);
    if (m) m.items_sold = Number(r.sold || 0);
  }

  const roleById = new Map(staffList.map((s) => [s.id, s.role]));

  const applyOrder = (staffId: string, o: { status: string; total: number; created_at: string }) => {
    const m = map.get(staffId);
    if (!m) return;
    if (o.status === "bekor") {
      m.cancelled_orders++;
      return;
    }
    const amt = Number(o.total || 0);
    m.total_orders++;
    m.total_revenue += amt;
    if (o.status === "yetkazildi") m.delivered_orders++;
    if (["yangi", "tayyor", "yolda"].includes(o.status)) m.active_orders++;
    if (o.created_at >= startIso && o.created_at < endIso) {
      m.today_orders++;
      m.today_revenue += amt;
    }
  };

  for (const o of sellerOrders.results || []) {
    if (roleById.get(o.seller_id) !== "courier") {
      applyOrder(o.seller_id, o);
    }
  }
  for (const o of courierOrders.results || []) {
    if (roleById.get(o.courier_id) === "courier") {
      applyOrder(o.courier_id, o);
    }
  }

  return map;
}

adminsRoutes.get("/me", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const admin = await getAdminRow(c.env.DB, user.id);
  const configured = isConfiguredAdmin(c.env, user.id);
  if (admin && !configured && admin.is_frozen) {
    return c.json({
      is_admin: false,
      is_seller: false,
      role: null,
      is_frozen: true,
      frozen_reason: admin.frozen_reason ?? null,
      user_id: user.id,
      full_name: admin.full_name ?? null,
      is_superadmin: false,
      admin_id: admin.id,
    });
  }
  if (admin || configured) {
    const role = configured || !admin || admin.role === "admin" ? "admin" : admin.role;
    return c.json({
      is_admin: role === "admin",
      is_seller: role === "seller" || role === "courier",
      role,
      is_frozen: false,
      frozen_reason: null,
      can_manage_products: configured || !admin || admin.can_manage_products !== 0,
      can_manage_orders: configured || !admin || admin.can_manage_orders !== 0,
      can_publish_channel: configured || !admin || admin.can_publish_channel !== 0,
      user_id: user.id,
      full_name: admin?.full_name ?? null,
      is_superadmin: configured,
      admin_id: admin?.id ?? null,
    });
  }
  return c.json({
    is_admin: false,
    is_seller: false,
    role: null,
    is_frozen: false,
    frozen_reason: null,
    user_id: user.id,
    full_name: null,
    is_superadmin: false,
    admin_id: null,
  });
});

adminsRoutes.get("/profile", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  let admin = await getAdminRow(c.env.DB, user.id);
  if (!admin && isConfiguredAdmin(c.env, user.id)) {
    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      "INSERT INTO admins (id, telegram_user_id, full_name, role, orders_enabled) VALUES (?, ?, ?, 'admin', 1)",
    )
      .bind(id, user.id, user.first_name || null)
      .run();
    admin = await getAdminRow(c.env.DB, user.id);
  }
  if (!admin) return c.json({ detail: "Profil topilmadi" }, 404);
  if (!isConfiguredAdmin(c.env, user.id) && admin.is_frozen) {
    return c.json({ detail: "❄️ Hisobingiz administrator tomonidan vaqtincha muzlatilgan" }, 403);
  }
  return c.json(formatAdminOut(c.env, admin));
});

adminsRoutes.patch("/profile", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  let admin = await getAdminRow(c.env.DB, user.id);
  if (!admin && isConfiguredAdmin(c.env, user.id)) {
    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      "INSERT INTO admins (id, telegram_user_id, full_name, role, orders_enabled) VALUES (?, ?, ?, 'admin', 1)",
    )
      .bind(id, user.id, user.first_name || null)
      .run();
    admin = await getAdminRow(c.env.DB, user.id);
  }
  if (!admin) return c.json({ detail: "Profil topilmadi" }, 404);
  if (!isConfiguredAdmin(c.env, user.id) && admin.is_frozen) {
    return c.json({ detail: "❄️ Hisobingiz administrator tomonidan vaqtincha muzlatilgan" }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const fullName =
    typeof body.full_name === "string" ? body.full_name.trim() || admin.full_name : admin.full_name;
  const phone = typeof body.phone === "string" ? body.phone.trim() || null : admin.phone;
  const address = typeof body.address === "string" ? body.address.trim() || null : admin.address;
  const latitude =
    body.latitude !== undefined && body.latitude !== null ? String(body.latitude) : admin.latitude;
  const longitude =
    body.longitude !== undefined && body.longitude !== null ? String(body.longitude) : admin.longitude;
  let dailyLimit = admin.daily_order_limit;
  let remaining = admin.remaining_order_slots;
  if (typeof body.daily_order_limit === "number" && body.daily_order_limit >= 0) {
    dailyLimit = Math.floor(body.daily_order_limit);
    remaining = dailyLimit;
  }
  const ordersEnabled =
    typeof body.orders_enabled === "boolean" ? (body.orders_enabled ? 1 : 0) : admin.orders_enabled;
  const channelId =
    typeof body.channel_id === "string" ? body.channel_id.trim() || null : admin.channel_id;
  const adExchangeOptIn =
    typeof body.ad_exchange_opt_in === "boolean"
      ? body.ad_exchange_opt_in
        ? 1
        : 0
      : admin.ad_exchange_opt_in
        ? 1
        : 0;

  await c.env.DB.prepare(
    `UPDATE admins
     SET full_name = ?, phone = ?, address = ?, latitude = ?, longitude = ?, daily_order_limit = ?, remaining_order_slots = ?, orders_enabled = ?, channel_id = ?, ad_exchange_opt_in = ?
     WHERE id = ?`,
  )
    .bind(fullName, phone, address, latitude, longitude, dailyLimit, remaining, ordersEnabled, channelId, adExchangeOptIn, admin.id)
    .run();

  const updated = (await getAdminRow(c.env.DB, user.id))!;
  return c.json(formatAdminOut(c.env, updated));
});

adminsRoutes.get("", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const rows = await c.env.DB.prepare("SELECT * FROM admins ORDER BY added_at ASC").all<AdminRow>();
  const staffList = rows.results || [];
  const metrics = await computeAllStaffMetrics(c.env.DB, staffList);
  return c.json(staffList.map((staff) => formatAdminOut(c.env, staff, metrics.get(staff.id))));
});

adminsRoutes.get("/:adminId/stats", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const adminId = c.req.param("adminId");
  const staff = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(adminId).first<AdminRow>();
  if (!staff) return c.json({ detail: "Foydalanuvchi topilmadi" }, 404);

  const metricsMap = await computeAllStaffMetrics(c.env.DB, [staff]);
  const stats = metricsMap.get(staff.id) ?? emptyMetrics();
  const isCourier = staff.role === "courier";

  const [recentOrdersRes, topProductsRes] = await Promise.all([
    isCourier
      ? c.env.DB.prepare(
          "SELECT id, customer_name, customer_phone, status, total, delivery_date, created_at FROM orders WHERE courier_id = ? ORDER BY created_at DESC LIMIT 8",
        )
          .bind(staff.id)
          .all<{
            id: string;
            customer_name: string;
            customer_phone: string;
            status: string;
            total: number;
            delivery_date: string;
            created_at: string;
          }>()
      : c.env.DB.prepare(
          "SELECT id, customer_name, customer_phone, status, total, delivery_date, created_at FROM orders WHERE seller_id = ? ORDER BY created_at DESC LIMIT 8",
        )
          .bind(staff.id)
          .all<{
            id: string;
            customer_name: string;
            customer_phone: string;
            status: string;
            total: number;
            delivery_date: string;
            created_at: string;
          }>(),
    isCourier
      ? Promise.resolve({ results: [] as Array<{ product_name: string; qty: number; revenue: number }> })
      : c.env.DB.prepare(
          `SELECT oi.product_name, SUM(oi.qty) AS qty, SUM(oi.price * oi.qty) AS revenue
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
           WHERE o.seller_id = ? AND o.status != 'bekor'
           GROUP BY oi.product_name
           ORDER BY revenue DESC LIMIT 5`,
        )
          .bind(staff.id)
          .all<{ product_name: string; qty: number; revenue: number }>(),
  ]);

  const avgOrderValue = stats.total_orders > 0 ? Math.round(stats.total_revenue / stats.total_orders) : 0;

  return c.json({
    staff: formatAdminOut(c.env, staff, stats),
    stats: { ...stats, avg_order_value: avgOrderValue },
    top_products: (topProductsRes.results || []).map((r) => ({
      name: r.product_name,
      qty: Number(r.qty || 0),
      revenue: Number(r.revenue || 0),
    })),
    recent_orders: recentOrdersRes.results || [],
  });
});

adminsRoutes.patch("/:adminId", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const adminId = c.req.param("adminId");
  const staff = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(adminId).first<AdminRow>();
  if (!staff) return c.json({ detail: "Foydalanuvchi topilmadi" }, 404);

  const isProtected = isConfiguredAdmin(c.env, staff.telegram_user_id);
  const body = (await c.req.json().catch(() => ({}))) as {
    full_name?: string | null;
    role?: string;
    daily_order_limit?: number;
    channel_id?: string | null;
    orders_enabled?: boolean;
    is_frozen?: boolean;
    frozen_reason?: string | null;
    can_manage_products?: boolean;
    can_manage_orders?: boolean;
    can_publish_channel?: boolean;
  };

  if (isProtected && (body.is_frozen === true || (body.role && body.role !== "admin") || body.orders_enabled === false)) {
    return c.json({ detail: "Asosiy administrator huquqlarini cheklab yoki muzlatib bo'lmaydi" }, 400);
  }

  let nextRole: AdminRow["role"] = staff.role;
  if (body.role !== undefined) {
    if (!["admin", "seller", "courier"].includes(body.role)) {
      return c.json({ detail: "Noto'g'ri rol" }, 422);
    }
    nextRole = body.role as AdminRow["role"];
  }

  const nextName = typeof body.full_name === "string" ? body.full_name.trim() || staff.full_name : staff.full_name;
  const nextChannel = typeof body.channel_id === "string" ? body.channel_id.trim() || null : staff.channel_id;

  let nextLimit = staff.daily_order_limit;
  let nextRemaining = staff.remaining_order_slots;
  if (typeof body.daily_order_limit === "number" && Number.isFinite(body.daily_order_limit) && body.daily_order_limit >= 0) {
    nextLimit = Math.floor(body.daily_order_limit);
    nextRemaining = nextLimit;
  }

  const prevFrozen = Boolean(staff.is_frozen);
  const nextFrozen = isProtected ? 0 : body.is_frozen !== undefined ? (body.is_frozen ? 1 : 0) : staff.is_frozen ? 1 : 0;
  const nextReason = nextFrozen
    ? typeof body.frozen_reason === "string"
      ? body.frozen_reason.trim() || null
      : (staff.frozen_reason ?? null)
    : null;

  // Freezing an account also pauses incoming orders automatically unless explicitly turned back on when unfreezing
  let nextOrdersEnabled = body.orders_enabled !== undefined ? (body.orders_enabled ? 1 : 0) : staff.orders_enabled;
  if (nextFrozen === 1) {
    nextOrdersEnabled = 0;
  } else if (prevFrozen && nextFrozen === 0 && body.orders_enabled === undefined) {
    nextOrdersEnabled = 1;
  }

  const nextCanProducts =
    isProtected ? 1 : body.can_manage_products !== undefined ? (body.can_manage_products ? 1 : 0) : staff.can_manage_products !== 0 ? 1 : 0;
  const nextCanOrders =
    isProtected ? 1 : body.can_manage_orders !== undefined ? (body.can_manage_orders ? 1 : 0) : staff.can_manage_orders !== 0 ? 1 : 0;
  const nextCanPublish =
    isProtected ? 1 : body.can_publish_channel !== undefined ? (body.can_publish_channel ? 1 : 0) : staff.can_publish_channel !== 0 ? 1 : 0;
  const nextAdExchangeOptIn =
    (body as { ad_exchange_opt_in?: boolean }).ad_exchange_opt_in !== undefined
      ? (body as { ad_exchange_opt_in?: boolean }).ad_exchange_opt_in
        ? 1
        : 0
      : staff.ad_exchange_opt_in
        ? 1
        : 0;

  await c.env.DB.prepare(
    `UPDATE admins
     SET full_name = ?, role = ?, daily_order_limit = ?, remaining_order_slots = ?, channel_id = ?,
         orders_enabled = ?, is_frozen = ?, frozen_reason = ?,
         can_manage_products = ?, can_manage_orders = ?, can_publish_channel = ?, ad_exchange_opt_in = ?
     WHERE id = ?`,
  )
    .bind(
      nextName,
      nextRole,
      nextLimit,
      nextRemaining,
      nextChannel,
      nextOrdersEnabled,
      nextFrozen,
      nextReason,
      nextCanProducts,
      nextCanOrders,
      nextCanPublish,
      nextAdExchangeOptIn,
      staff.id,
    )
    .run();

  if (prevFrozen !== Boolean(nextFrozen)) {
    const notice = nextFrozen
      ? `❄️ Sizning ${nextRole === "courier" ? "kuryer" : "sotuvchi"} hisobingiz administrator tomonidan vaqtincha muzlatildi.${nextReason ? `\nSabab: ${nextReason}` : ""}`
      : `✅ Hisobingiz administrator tomonidan qayta faollashtirildi! Endi yana ishlashingiz mumkin.`;
    c.executionCtx.waitUntil(sendTelegramMessage(c.env, staff.telegram_user_id, notice));
  }

  const updated = (await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(adminId).first<AdminRow>())!;
  const metrics = await computeAllStaffMetrics(c.env.DB, [updated]);
  return c.json(formatAdminOut(c.env, updated, metrics.get(updated.id)));
});

adminsRoutes.patch("/:adminId/orders-enabled", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const adminId = c.req.param("adminId");
  const staff = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(adminId).first<AdminRow>();
  if (!staff) return c.json({ detail: "Foydalanuvchi topilmadi" }, 404);
  if (isConfiguredAdmin(c.env, staff.telegram_user_id)) {
    return c.json({ detail: "Asosiy administrator uchun buyurtma kiritishni o'chirib bo'lmaydi" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { orders_enabled?: boolean };
  const enabled = body.orders_enabled !== undefined ? (body.orders_enabled ? 1 : 0) : staff.orders_enabled;
  await c.env.DB.prepare("UPDATE admins SET orders_enabled = ? WHERE id = ?").bind(enabled, staff.id).run();
  const updated = (await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(adminId).first<AdminRow>())!;
  const metrics = await computeAllStaffMetrics(c.env.DB, [updated]);
  return c.json(formatAdminOut(c.env, updated, metrics.get(updated.id)));
});

adminsRoutes.post("", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const body = (await c.req.json().catch(() => ({}))) as {
    telegram_user_id?: number;
    full_name?: string | null;
    role?: string;
    daily_order_limit?: number;
    channel_id?: string | null;
    can_manage_products?: boolean;
    can_manage_orders?: boolean;
    can_publish_channel?: boolean;
  };
  const tgId = Number(body.telegram_user_id);
  if (!Number.isInteger(tgId) || tgId <= 0) {
    return c.json({ detail: "telegram_user_id musbat butun son bo'lishi kerak" }, 422);
  }
  const role = body.role || "seller";
  if (!["admin", "seller", "courier"].includes(role)) {
    return c.json({ detail: "Noto'g'ri rol" }, 422);
  }
  const existing = await getAdminRow(c.env.DB, tgId);
  if (existing) return c.json({ detail: "Bu Telegram ID allaqachon ro'yxatda" }, 409);

  const id = crypto.randomUUID();
  const limit = Math.max(0, Math.floor(Number(body.daily_order_limit || 0)));
  const canProducts = body.can_manage_products === false ? 0 : 1;
  const canOrders = body.can_manage_orders === false ? 0 : 1;
  const canPublish = body.can_publish_channel === false ? 0 : 1;
  const adOptIn = (body as { ad_exchange_opt_in?: boolean }).ad_exchange_opt_in ? 1 : 0;

  await c.env.DB.prepare(
    `INSERT INTO admins (id, telegram_user_id, full_name, role, daily_order_limit, remaining_order_slots, channel_id, orders_enabled, is_frozen, can_manage_products, can_manage_orders, can_publish_channel, ad_exchange_opt_in)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`,
  )
    .bind(id, tgId, body.full_name?.trim() || null, role, limit, limit, body.channel_id?.trim() || null, canProducts, canOrders, canPublish, adOptIn)
    .run();

  const created = (await getAdminRow(c.env.DB, tgId))!;
  return c.json(formatAdminOut(c.env, created), 201);
});

adminsRoutes.delete("/:telegramUserId", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const tgId = Number.parseInt(c.req.param("telegramUserId"), 10);
  const staff = await getAdminRow(c.env.DB, tgId);
  if (!staff) return c.json({ detail: "Foydalanuvchi topilmadi" }, 404);
  if (isConfiguredAdmin(c.env, tgId)) {
    return c.json({ detail: "Konfiguratsiyadagi asosiy administratorni o'chirib bo'lmaydi" }, 400);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE products SET seller_id = NULL WHERE seller_id = ?").bind(staff.id),
    c.env.DB.prepare("UPDATE orders SET seller_id = NULL WHERE seller_id = ?").bind(staff.id),
    c.env.DB.prepare("UPDATE orders SET courier_id = NULL WHERE courier_id = ?").bind(staff.id),
    c.env.DB.prepare("DELETE FROM admins WHERE id = ?").bind(staff.id),
  ]);
  return c.json({ ok: true });
});
