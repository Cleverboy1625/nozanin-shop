import { Hono } from "hono";
import { requireUser } from "../lib/auth";
import { hydrateProducts } from "../lib/db-helpers";
import type { AppEnv, AppVariables, ProductRow } from "../lib/types";

export const favoritesRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

favoritesRoutes.get("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const favs = await c.env.DB.prepare(
    "SELECT product_id, created_at FROM favorites WHERE telegram_user_id = ? ORDER BY created_at DESC",
  )
    .bind(user.id)
    .all<{ product_id: string; created_at: string }>();

  const rows = favs.results || [];
  if (!rows.length) return c.json([]);

  const ph = rows.map(() => "?").join(",");
  const prodRes = await c.env.DB.prepare(`SELECT * FROM products WHERE id IN (${ph})`)
    .bind(...rows.map((r) => r.product_id))
    .all<ProductRow>();

  const hydrated = await hydrateProducts(c.env.DB, prodRes.results || [], user.id);
  const byId = new Map(hydrated.map((p) => [p.id, p]));
  return c.json(
    rows
      .filter((r) => byId.has(r.product_id))
      .map((r) => ({ product: byId.get(r.product_id), created_at: r.created_at })),
  );
});

favoritesRoutes.get("/ids", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const rows = await c.env.DB.prepare("SELECT product_id FROM favorites WHERE telegram_user_id = ?")
    .bind(user.id)
    .all<{ product_id: string }>();
  return c.json((rows.results || []).map((r) => r.product_id));
});

favoritesRoutes.post("/:productId", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  const existing = await c.env.DB.prepare(
    "SELECT id FROM favorites WHERE telegram_user_id = ? AND product_id = ?",
  )
    .bind(user.id, productId)
    .first();
  if (existing) return c.json({ ok: true, already: true }, 201);

  await c.env.DB.prepare("INSERT INTO favorites (id, telegram_user_id, product_id) VALUES (?, ?, ?)")
    .bind(crypto.randomUUID(), user.id, productId)
    .run();
  return c.json({ ok: true, already: false }, 201);
});

favoritesRoutes.delete("/:productId", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM favorites WHERE telegram_user_id = ? AND product_id = ?")
    .bind(user.id, c.req.param("productId"))
    .run();
  return c.json({ ok: true });
});
