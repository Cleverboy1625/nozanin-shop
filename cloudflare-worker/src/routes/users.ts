import { Hono } from "hono";
import { requireAdmin, requireUser } from "../lib/auth";
import { upsertShopUser, type ShopUserRow } from "../lib/db-helpers";
import { sendBroadcastMessages } from "../lib/telegram";
import type { AppEnv, AppVariables } from "../lib/types";

export const usersRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

function formatUser(row: ShopUserRow, ordersCount = 0, totalSpent = 0) {
  return {
    id: row.id,
    telegram_user_id: row.telegram_user_id,
    first_name: row.first_name,
    last_name: row.last_name,
    username: row.username,
    language: row.language || "uz",
    phone: row.phone,
    saved_address: row.saved_address,
    saved_latitude: row.saved_latitude,
    saved_longitude: row.saved_longitude,
    orders_count: ordersCount,
    total_spent: totalSpent,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
  };
}

usersRoutes.get("/me", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const row = await upsertShopUser(c.env.DB, {
    telegram_user_id: user.id,
    first_name: user.first_name,
    last_name: user.last_name,
    username: user.username,
  });
  const stats = await c.env.DB.prepare(
    "SELECT COUNT(id) AS cnt, COALESCE(SUM(total), 0) AS total_spent FROM orders WHERE telegram_user_id = ? AND status != 'bekor'",
  )
    .bind(user.id)
    .first<{ cnt: number; total_spent: number }>();
  return c.json(formatUser(row, Number(stats?.cnt || 0), Number(stats?.total_spent || 0)));
});

usersRoutes.patch("/me", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const body = (await c.req.json().catch(() => ({}))) as {
    first_name?: string;
    language?: string;
    phone?: string;
    saved_address?: string;
    saved_latitude?: number | string | null;
    saved_longitude?: number | string | null;
  };
  if (body.language !== undefined && body.language !== "uz" && body.language !== "ru") {
    return c.json({ detail: "language faqat 'uz' yoki 'ru' bo'lishi mumkin" }, 422);
  }
  const row = await upsertShopUser(c.env.DB, {
    telegram_user_id: user.id,
    first_name: body.first_name ?? user.first_name,
    last_name: user.last_name,
    username: user.username,
    language: body.language,
    phone: body.phone,
    saved_address: body.saved_address,
    saved_latitude:
      body.saved_latitude !== undefined && body.saved_latitude !== null ? String(body.saved_latitude) : undefined,
    saved_longitude:
      body.saved_longitude !== undefined && body.saved_longitude !== null ? String(body.saved_longitude) : undefined,
  });
  const stats = await c.env.DB.prepare(
    "SELECT COUNT(id) AS cnt, COALESCE(SUM(total), 0) AS total_spent FROM orders WHERE telegram_user_id = ? AND status != 'bekor'",
  )
    .bind(user.id)
    .first<{ cnt: number; total_spent: number }>();
  return c.json(formatUser(row, Number(stats?.cnt || 0), Number(stats?.total_spent || 0)));
});

usersRoutes.get("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const [usersRes, statsRes] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM shop_users ORDER BY last_seen_at DESC").all<ShopUserRow>(),
    c.env.DB.prepare(
      "SELECT telegram_user_id, COUNT(id) AS cnt, COALESCE(SUM(total), 0) AS spent FROM orders WHERE status != 'bekor' GROUP BY telegram_user_id",
    ).all<{ telegram_user_id: number; cnt: number; spent: number }>(),
  ]);
  const statMap = new Map<number, { cnt: number; spent: number }>();
  for (const s of statsRes.results || []) {
    statMap.set(s.telegram_user_id, { cnt: Number(s.cnt || 0), spent: Number(s.spent || 0) });
  }
  return c.json(
    (usersRes.results || []).map((u) => {
      const st = statMap.get(u.telegram_user_id) || { cnt: 0, spent: 0 };
      return formatUser(u, st.cnt, st.spent);
    }),
  );
});

usersRoutes.post("/broadcast", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as { text?: string; image_url?: string | null };
  const text = String(body.text || "").trim();
  if (!text) return c.json({ detail: "Xabar matnini kiriting" }, 422);

  const [uRes, oRes] = await Promise.all([
    c.env.DB.prepare("SELECT telegram_user_id FROM shop_users").all<{ telegram_user_id: number }>(),
    c.env.DB.prepare("SELECT DISTINCT telegram_user_id FROM orders").all<{ telegram_user_id: number }>(),
  ]);
  const idSet = new Set<number>();
  for (const r of uRes.results || []) if (r.telegram_user_id) idSet.add(r.telegram_user_id);
  for (const r of oRes.results || []) if (r.telegram_user_id) idSet.add(r.telegram_user_id);
  const recipients = Array.from(idSet).sort((a, b) => a - b);

  if (recipients.length) {
    const imgUrl = body.image_url?.trim() || null;
    c.executionCtx.waitUntil(sendBroadcastMessages(c.env, recipients, text, imgUrl));
  }
  return c.json({ ok: true, queued_recipients: recipients.length });
});
