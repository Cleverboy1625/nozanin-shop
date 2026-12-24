import { Hono } from "hono";
import { hydrateProducts } from "../lib/db-helpers";
import { fuzzyScore } from "../lib/fuzzy";
import type { AppEnv, AppVariables, ProductRow } from "../lib/types";

export const searchRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

searchRoutes.get("/products", async (c) => {
  const q = (c.req.query("q") || "").trim();
  const category = c.req.query("category");
  const minPrice = c.req.query("min_price") ? Number(c.req.query("min_price")) : null;
  const maxPrice = c.req.query("max_price") ? Number(c.req.query("max_price")) : null;
  const size = c.req.query("size");
  const color = c.req.query("color");

  const res =
    category && category !== "hammasi"
      ? await c.env.DB.prepare("SELECT * FROM products WHERE category = ? ORDER BY created_at DESC")
          .bind(category)
          .all<ProductRow>()
      : await c.env.DB.prepare("SELECT * FROM products ORDER BY created_at DESC").all<ProductRow>();

  const hydrated = await hydrateProducts(c.env.DB, res.results || []);
  const scored: Array<{ score: number; item: Record<string, unknown> }> = [];

  for (const p of hydrated) {
    if (!p.variants.length) continue;
    if (minPrice !== null && !p.variants.some((v) => v.price >= minPrice)) continue;
    if (maxPrice !== null && !p.variants.some((v) => v.price <= maxPrice)) continue;
    if (size && !p.variants.some((v) => v.label === size)) continue;
    if (color && !p.variants.some((v) => (v.color || "").toLowerCase() === color.toLowerCase())) continue;

    const attrText = Object.values(p.attributes || {}).join(" ");
    const sellerText = p.seller_info?.name || "";
    const score = q ? fuzzyScore(q, p.name, p.category, p.description, attrText, sellerText) : 100;
    if (q && score <= 0) continue;

    scored.push({
      score,
      item: {
        id: p.id,
        name: p.name,
        category: p.category,
        description: p.description,
        image_url: p.image_url,
        price: Math.min(...p.variants.map((v) => v.price)),
        rating: p.rating,
        is_original: p.is_original,
        is_new: p.is_new,
        is_cheapest_in_category: p.is_cheapest_in_category,
        match_score: score,
        is_fuzzy: q ? score < 90 : false,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return c.json(scored.map((s) => s.item));
});
