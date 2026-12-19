import { Hono } from "hono";
import { requireAdmin } from "../lib/auth";
import { getOrCreateStoreSettings, nowIso } from "../lib/db-helpers";
import type { AppEnv, AppVariables } from "../lib/types";

export const settingsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

settingsRoutes.get("", async (c) => {
  const row = await getOrCreateStoreSettings(c.env.DB);
  return c.json(row);
});

settingsRoutes.put("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const current = await getOrCreateStoreSettings(c.env.DB);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const storeName = String(body.store_name ?? current.store_name).trim();
  if (!storeName) return c.json({ detail: "store_name bo'sh bo'lishi mumkin emas" }, 422);

  await c.env.DB.prepare(
    `UPDATE store_settings
     SET store_name = ?, tagline = ?, city = ?, delivery_note = ?, phone = ?, telegram_username = ?, address = ?, work_hours = ?, delivery_fee = ?, free_delivery_from = ?, channel_id = ?, updated_at = ?
     WHERE id = 'default'`,
  )
    .bind(
      storeName,
      String(body.tagline ?? current.tagline).trim(),
      String(body.city ?? current.city).trim() || "Toshkent",
      String(body.delivery_note ?? current.delivery_note).trim() || "1 kunda yetkazish",
      String(body.phone ?? current.phone).trim(),
      String(body.telegram_username ?? current.telegram_username).trim(),
      String(body.address ?? current.address).trim(),
      String(body.work_hours ?? current.work_hours).trim(),
      Math.max(0, Math.floor(Number(body.delivery_fee ?? current.delivery_fee ?? 0))),
      Math.max(0, Math.floor(Number(body.free_delivery_from ?? current.free_delivery_from ?? 0))),
      String(body.channel_id ?? current.channel_id ?? "").trim(),
      nowIso(),
    )
    .run();

  return c.json(await getOrCreateStoreSettings(c.env.DB));
});
