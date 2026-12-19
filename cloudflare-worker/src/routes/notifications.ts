import { Hono } from "hono";
import { requireAdmin, requireUser } from "../lib/auth";
import type { AppEnv, AppVariables } from "../lib/types";

export const notificationsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

interface NotifRow {
  id: string;
  telegram_user_id: number;
  title: string;
  body: string;
  kind: string;
  is_read: number;
  created_at: string;
}

notificationsRoutes.get("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const res = await c.env.DB.prepare(
    "SELECT * FROM notifications WHERE telegram_user_id = ? ORDER BY created_at DESC",
  )
    .bind(user.id)
    .all<NotifRow>();
  return c.json((res.results || []).map((n) => ({ ...n, is_read: Boolean(n.is_read) })));
});

notificationsRoutes.post("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as {
    telegram_user_id?: number;
    title?: string;
    body?: string;
    kind?: string;
  };
  if (!body.telegram_user_id) return c.json({ detail: "telegram_user_id kerak" }, 400);
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO notifications (id, telegram_user_id, title, body, kind, is_read) VALUES (?, ?, ?, ?, ?, 0)",
  )
    .bind(id, Number(body.telegram_user_id), String(body.title || "Notification"), String(body.body || ""), String(body.kind || "info"))
    .run();
  const row = (await c.env.DB.prepare("SELECT * FROM notifications WHERE id = ?").bind(id).first<NotifRow>())!;
  return c.json({ ...row, is_read: Boolean(row.is_read) }, 201);
});

notificationsRoutes.patch("/:notificationId/read", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const id = c.req.param("notificationId");
  const existing = await c.env.DB.prepare(
    "SELECT id FROM notifications WHERE id = ? AND telegram_user_id = ?",
  )
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ detail: "Bildirishnoma topilmadi" }, 404);
  await c.env.DB.prepare("UPDATE notifications SET is_read = 1 WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});
