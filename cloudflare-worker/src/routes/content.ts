import { Hono } from "hono";
import { requireAdmin } from "../lib/auth";
import type { AppEnv, AppVariables } from "../lib/types";

export const contentRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

interface CategoryRow {
  id: string;
  name: string;
  slug: string;
  icon: string;
  active: number;
  created_at: string;
}

interface HeroRow {
  id: string;
  title: string;
  subtitle: string;
  image_url: string | null;
  button_text: string;
  button_link: string;
  active: number;
  created_at: string;
}

contentRoutes.get("/categories", async (c) => {
  const res = await c.env.DB.prepare(
    "SELECT * FROM categories WHERE active = 1 ORDER BY created_at ASC",
  ).all<CategoryRow>();
  return c.json(
    (res.results || []).map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      icon: r.icon,
      active: Boolean(r.active),
    })),
  );
});

contentRoutes.post("/categories", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    slug?: string;
    icon?: string;
    active?: boolean;
  };
  const name = String(body.name || "").trim();
  const slug = String(body.slug || "").trim();
  if (!name || !/^[a-z0-9-]+$/.test(slug)) {
    return c.json({ detail: "Kategoriya nomi va slug (a-z0-9-) to'g'ri kiritilishi shart" }, 422);
  }
  const existing = await c.env.DB.prepare("SELECT id FROM categories WHERE slug = ? OR name = ?")
    .bind(slug, name)
    .first();
  if (existing) return c.json({ detail: "Bu kategoriya allaqachon mavjud" }, 409);

  const id = crypto.randomUUID();
  const icon = String(body.icon || "✨").trim().slice(0, 10) || "✨";
  const active = body.active === false ? 0 : 1;
  await c.env.DB.prepare("INSERT INTO categories (id, name, slug, icon, active) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, slug, icon, active)
    .run();
  return c.json({ id, name, slug, icon, active: Boolean(active) }, 201);
});

contentRoutes.patch("/categories/:categoryId", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const categoryId = c.req.param("categoryId");
  const cat = await c.env.DB.prepare("SELECT * FROM categories WHERE id = ?").bind(categoryId).first<CategoryRow>();
  if (!cat) return c.json({ detail: "Kategoriya topilmadi" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    slug?: string;
    icon?: string;
    active?: boolean;
  };
  const name = String(body.name ?? cat.name).trim();
  const slug = String(body.slug ?? cat.slug).trim();
  const conflict = await c.env.DB.prepare(
    "SELECT id FROM categories WHERE id != ? AND (slug = ? OR name = ?)",
  )
    .bind(categoryId, slug, name)
    .first();
  if (conflict) return c.json({ detail: "Bu kategoriya nomi yoki slug allaqachon mavjud" }, 409);

  const icon = String(body.icon ?? cat.icon).trim().slice(0, 10) || "✨";
  const active = body.active === undefined ? cat.active : body.active ? 1 : 0;
  await c.env.DB.prepare("UPDATE categories SET name = ?, slug = ?, icon = ?, active = ? WHERE id = ?")
    .bind(name, slug, icon, active, categoryId)
    .run();
  return c.json({ id: categoryId, name, slug, icon, active: Boolean(active) });
});

contentRoutes.delete("/categories/:categoryId", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const categoryId = c.req.param("categoryId");
  const cat = await c.env.DB.prepare("SELECT id FROM categories WHERE id = ?").bind(categoryId).first();
  if (!cat) return c.json({ detail: "Kategoriya topilmadi" }, 404);
  await c.env.DB.prepare("UPDATE categories SET active = 0 WHERE id = ?").bind(categoryId).run();
  return c.json({ ok: true });
});

contentRoutes.get("/hero", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT * FROM hero_banners WHERE active = 1 ORDER BY created_at DESC LIMIT 1",
  ).first<HeroRow>();
  if (!row) return c.json(null);
  return c.json({
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    image_url: row.image_url,
    button_text: row.button_text,
    button_link: row.button_link,
    active: Boolean(row.active),
  });
});

contentRoutes.put("/hero", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as {
    title?: string;
    subtitle?: string;
    image_url?: string | null;
    button_text?: string;
    button_link?: string;
    active?: boolean;
  };
  const title = String(body.title || "").trim();
  if (!title) return c.json({ detail: "Sarlavha kiritilishi shart" }, 422);
  const subtitle = String(body.subtitle || "").trim();
  const imageUrl = body.image_url?.trim() || null;
  const buttonText = String(body.button_text || "Mahsulotlarni ko'rish").trim();
  const buttonLink = String(body.button_link || "").trim();
  const active = body.active === false ? 0 : 1;

  const existing = await c.env.DB.prepare(
    "SELECT id FROM hero_banners ORDER BY created_at DESC LIMIT 1",
  ).first<{ id: string }>();
  const id = existing?.id || crypto.randomUUID();

  if (existing) {
    await c.env.DB.prepare(
      "UPDATE hero_banners SET title = ?, subtitle = ?, image_url = ?, button_text = ?, button_link = ?, active = ? WHERE id = ?",
    )
      .bind(title, subtitle, imageUrl, buttonText, buttonLink, active, id)
      .run();
  } else {
    await c.env.DB.prepare(
      "INSERT INTO hero_banners (id, title, subtitle, image_url, button_text, button_link, active) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, title, subtitle, imageUrl, buttonText, buttonLink, active)
      .run();
  }
  return c.json({ id, title, subtitle, image_url: imageUrl, button_text: buttonText, button_link: buttonLink, active: Boolean(active) });
});

contentRoutes.delete("/hero", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  await c.env.DB.prepare("UPDATE hero_banners SET active = 0").run();
  return c.json({ ok: true });
});
