import { Hono } from "hono";
import { getAdminRow, isConfiguredAdmin, requireAdmin, requireUser } from "../lib/auth";
import type { AdminRow, AppEnv, AppVariables } from "../lib/types";

export const adminsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

function formatAdminOut(env: AppEnv, staff: AdminRow) {
  return {
    id: staff.id,
    telegram_user_id: staff.telegram_user_id,
    full_name: staff.full_name,
    role: staff.role,
    protected: isConfiguredAdmin(env, staff.telegram_user_id),
    orders_enabled: Boolean(staff.orders_enabled),
    phone: staff.phone,
    address: staff.address,
    latitude: staff.latitude,
    longitude: staff.longitude,
    daily_order_limit: staff.daily_order_limit,
    remaining_order_slots: staff.remaining_order_slots,
    channel_id: staff.channel_id,
  };
}

adminsRoutes.get("/me", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const admin = await getAdminRow(c.env.DB, user.id);
  const configured = isConfiguredAdmin(c.env, user.id);
  if (admin || configured) {
    const role = configured || !admin || admin.role === "admin" ? "admin" : admin.role;
    return c.json({
      is_admin: role === "admin",
      is_seller: role === "seller" || role === "courier",
      role,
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

  await c.env.DB.prepare(
    `UPDATE admins
     SET full_name = ?, phone = ?, address = ?, latitude = ?, longitude = ?, daily_order_limit = ?, remaining_order_slots = ?, orders_enabled = ?, channel_id = ?
     WHERE id = ?`,
  )
    .bind(fullName, phone, address, latitude, longitude, dailyLimit, remaining, ordersEnabled, channelId, admin.id)
    .run();

  const updated = (await getAdminRow(c.env.DB, user.id))!;
  return c.json(formatAdminOut(c.env, updated));
});

adminsRoutes.get("", async (c) => {
  const actor = await requireAdmin(c);
  if (actor instanceof Response) return actor;
  const rows = await c.env.DB.prepare("SELECT * FROM admins ORDER BY added_at ASC").all<AdminRow>();
  return c.json((rows.results || []).map((staff) => formatAdminOut(c.env, staff)));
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
  return c.json(formatAdminOut(c.env, updated));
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
  await c.env.DB.prepare(
    `INSERT INTO admins (id, telegram_user_id, full_name, role, daily_order_limit, remaining_order_slots, channel_id, orders_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  )
    .bind(id, tgId, body.full_name?.trim() || null, role, limit, limit, body.channel_id?.trim() || null)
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
