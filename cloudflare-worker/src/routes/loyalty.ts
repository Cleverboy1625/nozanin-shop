import { Hono } from "hono";
import { requireAdmin, requireUser } from "../lib/auth";
import type { AppEnv, AppVariables } from "../lib/types";

export const loyaltyRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

interface LoyaltyRow {
  id: string;
  title: string;
  description: string;
  offer_type: string;
  value: number;
  min_total: number;
  active: number;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}

loyaltyRoutes.get("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const res = await c.env.DB.prepare("SELECT * FROM loyalty_offers WHERE active = 1 ORDER BY created_at DESC").all<LoyaltyRow>();
  return c.json((res.results || []).map((r) => ({ ...r, active: Boolean(r.active) })));
});

loyaltyRoutes.post("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as Partial<LoyaltyRow> & { active?: boolean };
  const title = String(body.title || "").trim();
  if (!title) return c.json({ detail: "Sarlavha kerak" }, 422);
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO loyalty_offers (id, title, description, offer_type, value, min_total, active, starts_at, ends_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      title,
      String(body.description || ""),
      String(body.offer_type || "percent"),
      Math.max(0, Math.floor(Number(body.value || 0))),
      Math.max(0, Math.floor(Number(body.min_total || 0))),
      body.active === false ? 0 : 1,
      body.starts_at || null,
      body.ends_at || null,
    )
    .run();
  const row = (await c.env.DB.prepare("SELECT * FROM loyalty_offers WHERE id = ?").bind(id).first<LoyaltyRow>())!;
  return c.json({ ...row, active: Boolean(row.active) }, 201);
});

loyaltyRoutes.patch("/:offerId", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const id = c.req.param("offerId");
  const cur = await c.env.DB.prepare("SELECT * FROM loyalty_offers WHERE id = ?").bind(id).first<LoyaltyRow>();
  if (!cur) return c.json({ detail: "Taklif topilmadi" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Partial<LoyaltyRow> & { active?: boolean };
  await c.env.DB.prepare(
    `UPDATE loyalty_offers SET title = ?, description = ?, offer_type = ?, value = ?, min_total = ?, active = ?, starts_at = ?, ends_at = ? WHERE id = ?`,
  )
    .bind(
      String(body.title ?? cur.title),
      String(body.description ?? cur.description),
      String(body.offer_type ?? cur.offer_type),
      Math.max(0, Math.floor(Number(body.value ?? cur.value))),
      Math.max(0, Math.floor(Number(body.min_total ?? cur.min_total))),
      body.active === undefined ? cur.active : body.active ? 1 : 0,
      body.starts_at ?? cur.starts_at,
      body.ends_at ?? cur.ends_at,
      id,
    )
    .run();
  return c.json({ ok: true });
});

loyaltyRoutes.delete("/:offerId", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const id = c.req.param("offerId");
  const cur = await c.env.DB.prepare("SELECT id FROM loyalty_offers WHERE id = ?").bind(id).first();
  if (!cur) return c.json({ detail: "Taklif topilmadi" }, 404);
  await c.env.DB.prepare("DELETE FROM loyalty_offers WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});
