import { Hono } from "hono";
import {
  checkStaffPermission,
  getAdminRow,
  getOptionalUser,
  isConfiguredAdmin,
  requireAdmin,
  requireSellerOrAdmin,
  requireUser,
} from "../lib/auth";
import { generateProductPostCopy, type PostStyle } from "../lib/copywriting";
import { hydrateProducts, toCsvWithBom } from "../lib/db-helpers";
import { buildProductSnapshot, parseChatTargets, publishProductPost } from "../lib/telegram";
import type { AppEnv, AppVariables, ProductRow, VariantRow } from "../lib/types";

export const productsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

function splitVals(s: string | undefined): Set<string> {
  if (!s) return new Set();
  const sep = s.includes(",") ? "," : s.includes(";") ? ";" : null;
  if (!sep) return new Set([s.trim()].filter(Boolean));
  return new Set(s.split(sep).map((x) => x.trim()).filter(Boolean));
}

async function ensureCanManageProduct(
  env: AppEnv,
  product: ProductRow,
  userId: number,
): Promise<{ isSuperadmin: boolean; error?: string }> {
  const actor = await getAdminRow(env.DB, userId);
  const isSuperadmin = isConfiguredAdmin(env, userId) || (actor !== null && actor.role === "admin");
  if (!isSuperadmin && (!actor || product.seller_id !== actor.id)) {
    return { isSuperadmin: false, error: "Faqat o'zingizning mahsulotingizni tahrirlaysiz" };
  }
  return { isSuperadmin };
}

productsRoutes.get("", async (c) => {
  const category = c.req.query("category");
  const minPrice = c.req.query("min_price") ? Number(c.req.query("min_price")) : null;
  const maxPrice = c.req.query("max_price") ? Number(c.req.query("max_price")) : null;
  const sizes = splitVals(c.req.query("sizes"));
  const colors = splitVals(c.req.query("colors"));
  const inStockParam = c.req.query("in_stock");
  const inStock = inStockParam === "true" ? true : inStockParam === "false" ? false : null;
  const sort = c.req.query("sort");

  const viewer = await getOptionalUser(c);
  const res =
    category && category !== "hammasi"
      ? await c.env.DB.prepare("SELECT * FROM products WHERE category = ? ORDER BY created_at DESC")
          .bind(category)
          .all<ProductRow>()
      : await c.env.DB.prepare("SELECT * FROM products ORDER BY created_at DESC").all<ProductRow>();

  let list = await hydrateProducts(c.env.DB, res.results || [], viewer?.id ?? null);

  list = list.filter((p) => {
    const prices = p.variants.map((v) => v.price);
    if (minPrice !== null || maxPrice !== null) {
      if (!prices.length) return false;
      if (minPrice !== null && !prices.some((pr) => pr >= minPrice)) return false;
      if (maxPrice !== null && !prices.some((pr) => pr <= maxPrice)) return false;
    }
    if (sizes.size && !p.variants.some((v) => sizes.has(v.label))) return false;
    if (colors.size && !p.variants.some((v) => v.color && colors.has(v.color))) return false;
    if (inStock !== null) {
      const has = p.variants.some((v) => v.stock_qty > 0);
      if (inStock ? !has : has) return false;
    }
    return true;
  });

  if (sort === "cheap") {
    list.sort((a, b) => {
      const am = a.variants.length ? Math.min(...a.variants.map((v) => v.price)) : 0;
      const bm = b.variants.length ? Math.min(...b.variants.map((v) => v.price)) : 0;
      return am - bm;
    });
  } else if (sort === "popular") {
    list.sort((a, b) => b.rating_count - a.rating_count || b.rating - a.rating);
  }

  return c.json(list);
});

productsRoutes.get("/export/csv", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;

  const prodRes = await c.env.DB.prepare("SELECT * FROM products ORDER BY created_at DESC").all<ProductRow>();
  const products = await hydrateProducts(c.env.DB, prodRes.results || []);
  const sellersRes = await c.env.DB.prepare("SELECT id, full_name FROM admins").all<{
    id: string;
    full_name: string | null;
  }>();
  const sellerMap = new Map((sellersRes.results || []).map((s) => [s.id, s.full_name || ""]));

  const rows: Array<Array<string | number | null | undefined>> = [
    ["Mahsulot ID", "Nomi", "Kategoriya", "Sotuvchi", "Variant", "Rang", "Narx (so'm)", "Eski narx", "Zaxira (dona)"],
  ];
  for (const p of products) {
    const sellerName = p.seller_id ? sellerMap.get(p.seller_id) || "" : "";
    for (const v of p.variants) {
      rows.push([
        p.id.slice(0, 8),
        p.name,
        p.category,
        sellerName,
        v.label,
        v.color || "",
        v.price,
        v.old_price ?? "",
        v.stock_qty,
      ]);
    }
  }
  return new Response(toCsvWithBom(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="ombor-qoldigi.csv"',
    },
  });
});

productsRoutes.post("/upload-image", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const permErr = await checkStaffPermission(c, actor.id, "can_manage_products");
  if (permErr) return permErr;

  const formData = await c.req.formData().catch(() => null);
  const file = formData?.get("file");
  if (!file || !(file instanceof File)) {
    return c.json({ detail: "Rasm fayli yuborilmadi" }, 400);
  }
  const mime = file.type || "";
  if (!mime.startsWith("image/") || mime === "image/svg+xml") {
    return c.json({ detail: "Faqat rasm (JPG, PNG, WEBP, GIF) yuklash mumkin" }, 400);
  }
  if (file.size === 0) return c.json({ detail: "Rasm fayli bo'sh" }, 400);
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return c.json({ detail: "Rasm hajmi 10 MB dan oshmasligi kerak" }, 413);
  }

  const origName = file.name || "image.jpg";
  const dotIdx = origName.lastIndexOf(".");
  let ext = dotIdx >= 0 ? origName.slice(dotIdx).toLowerCase() : ".jpg";
  if (!ALLOWED_EXT.has(ext)) {
    ext = mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : mime === "image/gif" ? ".gif" : ".jpg";
  }

  const filename = `${crypto.randomUUID().replace(/-/g, "")}${ext}`;
  const bytes = await file.arrayBuffer();
  if (c.env.IMAGES) {
    await c.env.IMAGES.put(filename, bytes, {
      httpMetadata: {
        contentType: mime,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  } else {
    if (file.size > 950_000) {
      return c.json({ detail: "Rasm hajmi 950 KB dan oshmasligi kerak (avtomatik siqiladi)" }, 413);
    }
    await c.env.DB.prepare(
      "INSERT OR REPLACE INTO uploaded_images (filename, content_type, data) VALUES (?, ?, ?)",
    )
      .bind(filename, mime, new Uint8Array(bytes))
      .run();
  }

  return c.json({
    ok: true,
    url: `/product-images/${filename}`,
    format: ext.slice(1),
    original_bytes: file.size,
    optimized_bytes: file.size,
  });
});

productsRoutes.get("/:productId/post-preview", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const varsRes = await c.env.DB.prepare("SELECT * FROM variants WHERE product_id = ?")
    .bind(productId)
    .all<VariantRow>();
  const rawStyle = c.req.query("style") || "sales";
  const style: PostStyle = rawStyle === "premium" || rawStyle === "minimal" ? rawStyle : "sales";
  const snapshot = await buildProductSnapshot(
    c.env,
    { ...prod, variants: varsRes.results || [] },
    actor.id,
    style,
  );
  return c.json({
    product_id: prod.id,
    style,
    caption: generateProductPostCopy(snapshot, style),
    targets: snapshot.chat_ids,
    image_url: prod.image_url,
  });
});

productsRoutes.post("/:productId/publish", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const pubPermErr = await checkStaffPermission(c, actor.id, "can_publish_channel");
  if (pubPermErr) return pubPermErr;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const body = (await c.req.json().catch(() => ({}))) as {
    style?: string;
    caption?: string;
    channel_id?: string;
  };
  const style: PostStyle =
    body.style === "premium" || body.style === "minimal" ? body.style : "sales";
  const varsRes = await c.env.DB.prepare("SELECT * FROM variants WHERE product_id = ?")
    .bind(productId)
    .all<VariantRow>();
  const snapshot = await buildProductSnapshot(
    c.env,
    { ...prod, variants: varsRes.results || [] },
    actor.id,
    style,
  );
  const overrideTargets = body.channel_id ? parseChatTargets(body.channel_id) : null;
  const originUrl = new URL(c.req.url).origin;
  const result = await publishProductPost(c.env, snapshot, {
    chatIds: overrideTargets,
    style,
    customCaption: body.caption || null,
    originUrl,
  });
  return c.json(result);
});

async function hasUserReceivedProduct(db: D1Database, telegramUserId: number, productId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT o.id
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       LEFT JOIN variants v ON v.id = oi.variant_id
       JOIN products p ON p.id = ?
       WHERE o.telegram_user_id = ?
         AND o.status = 'yetkazildi'
         AND (v.product_id = p.id OR LOWER(oi.product_name) = LOWER(p.name))
       LIMIT 1`,
    )
    .bind(productId, telegramUserId)
    .first<{ id: string }>();
  return Boolean(row);
}

productsRoutes.get("/:productId", async (c) => {
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  const user = await getOptionalUser(c);
  if (user) {
    await c.env.DB.prepare(
      "INSERT INTO analytics_events (id, telegram_user_id, event_type, product_id) VALUES (?, ?, 'view', ?)",
    )
      .bind(crypto.randomUUID(), user.id, prod.id)
      .run();
  }

  const [hydratedList, imagesRes, guideRow, reviewsRes, viewsRow, cartRow, canReview] = await Promise.all([
    hydrateProducts(c.env.DB, [prod], user?.id ?? null),
    c.env.DB.prepare("SELECT id, url, position FROM product_images WHERE product_id = ? ORDER BY position ASC")
      .bind(productId)
      .all<{ id: string; url: string; position: number }>(),
    c.env.DB.prepare("SELECT content FROM product_size_guides WHERE product_id = ?")
      .bind(productId)
      .first<{ content: string }>(),
    c.env.DB.prepare(
      "SELECT id, product_id, author_name, text, created_at FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC",
    )
      .bind(productId)
      .all(),
    c.env.DB.prepare("SELECT COUNT(id) AS cnt FROM analytics_events WHERE event_type = 'view' AND product_id = ?")
      .bind(productId)
      .first<{ cnt: number }>(),
    c.env.DB.prepare(
      "SELECT COUNT(id) AS cnt FROM analytics_events WHERE event_type = 'add_to_cart' AND product_id = ?",
    )
      .bind(productId)
      .first<{ cnt: number }>(),
    user ? hasUserReceivedProduct(c.env.DB, user.id, productId) : Promise.resolve(false),
  ]);

  return c.json({
    ...hydratedList[0],
    images: imagesRes.results || [],
    size_guide: guideRow?.content ?? null,
    reviews: reviewsRes.results || [],
    views_count: Number(viewsRow?.cnt || 0),
    in_cart_count: Number(cartRow?.cnt || 0),
    can_review: canReview,
    review_block_reason: canReview
      ? null
      : "Izoh va baho qoldirish uchun ushbu mahsulotni xarid qilib, qabul qilib olgan bo‘lishingiz kerak.",
  });
});

productsRoutes.post("/:productId/rating", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { stars?: number };
  const stars = Math.floor(Number(body.stars || 0));
  if (stars < 1 || stars > 5) return c.json({ detail: "Baho 1 dan 5 gacha bo'lishi kerak" }, 422);

  await c.env.DB.prepare(
    `INSERT INTO product_ratings (id, product_id, telegram_user_id, stars)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(product_id, telegram_user_id) DO UPDATE SET stars = excluded.stars`,
  )
    .bind(crypto.randomUUID(), productId, user.id, stars)
    .run();

  const agg = await c.env.DB.prepare(
    "SELECT AVG(stars) AS avg_s, COUNT(id) AS cnt FROM product_ratings WHERE product_id = ?",
  )
    .bind(productId)
    .first<{ avg_s: number; cnt: number }>();

  return c.json({
    product_id: productId,
    rating: Math.round((Number(agg?.avg_s) || 0) * 10) / 10,
    rating_count: Number(agg?.cnt || 0),
    user_stars: stars,
  });
});

productsRoutes.post("/:productId/reviews", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  const purchased = await hasUserReceivedProduct(c.env.DB, user.id, productId);
  if (!purchased) {
    return c.json(
      { detail: "Izoh faqat mahsulotni xarid qilib, qabul qilib olgandan so‘ng yozilishi mumkin" },
      403,
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { author_name?: string; text?: string };
  const text = String(body.text || "").trim();
  if (!text) return c.json({ detail: "Izoh matnini kiriting" }, 422);
  const authorName = (body.author_name || user.first_name || `Foydalanuvchi ${user.id}`).trim();

  const existing = await c.env.DB.prepare(
    "SELECT id FROM product_reviews WHERE product_id = ? AND telegram_user_id = ?",
  )
    .bind(productId, user.id)
    .first<{ id: string }>();

  if (existing) {
    await c.env.DB.prepare("UPDATE product_reviews SET text = ?, author_name = ? WHERE id = ?")
      .bind(text, authorName, existing.id)
      .run();
    const row = await c.env.DB.prepare("SELECT id, product_id, author_name, text, created_at FROM product_reviews WHERE id = ?")
      .bind(existing.id)
      .first();
    return c.json(row, 201);
  }

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO product_reviews (id, product_id, telegram_user_id, author_name, text) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, productId, user.id, authorName, text)
    .run();
  const row = await c.env.DB.prepare("SELECT id, product_id, author_name, text, created_at FROM product_reviews WHERE id = ?")
    .bind(id)
    .first();
  return c.json(row, 201);
});

productsRoutes.get("/:productId/reviews", async (c) => {
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const res = await c.env.DB.prepare(
    "SELECT id, product_id, author_name, text, created_at FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC",
  )
    .bind(productId)
    .all();
  return c.json(res.results || []);
});

interface ProductBody {
  name?: string;
  category?: string;
  emoji?: string;
  description?: string;
  image_url?: string | null;
  seller_id?: string | null;
  is_original?: boolean;
  attributes?: Record<string, string> | null;
  publish_to_channel?: boolean;
  post_style?: string;
  variants?: Array<{
    label?: string;
    color?: string | null;
    image_url?: string | null;
    price?: number;
    old_price?: number | null;
    stock_qty?: number;
  }>;
}

productsRoutes.post("", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const permErr = await checkStaffPermission(c, actor.id, "can_manage_products");
  if (permErr) return permErr;
  const body = (await c.req.json().catch(() => ({}))) as ProductBody;
  const name = String(body.name || "").trim();
  const category = String(body.category || "").trim();
  if (!name || !/^[a-z0-9-]+$/.test(category)) {
    return c.json({ detail: "Mahsulot nomi va kategoriyasi to'g'ri kiritilishi shart" }, 422);
  }
  if (!Array.isArray(body.variants) || !body.variants.length) {
    return c.json({ detail: "Kamida bitta variant kerak" }, 400);
  }

  const actorRow = await getAdminRow(c.env.DB, actor.id);
  const canAssign = isConfiguredAdmin(c.env, actor.id) || (actorRow !== null && actorRow.role === "admin");
  const sellerId = canAssign
    ? body.seller_id || null
    : actorRow && actorRow.role === "seller"
      ? actorRow.id
      : null;

  if (sellerId) {
    const exists = await c.env.DB.prepare("SELECT id FROM admins WHERE id = ?").bind(sellerId).first();
    if (!exists) return c.json({ detail: "Sotuvchi topilmadi" }, 400);
  }

  const productId = crypto.randomUUID();
  const emoji = (body.emoji || "👗").trim() || "👗";
  const description = (body.description || "").trim();
  const imageUrl = body.image_url?.trim() || null;
  const isOriginal = body.is_original ? 1 : 0;
  const attrsJson =
    body.attributes && typeof body.attributes === "object" && !Array.isArray(body.attributes)
      ? JSON.stringify(body.attributes)
      : null;

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "INSERT INTO products (id, name, category, emoji, description, image_url, seller_id, is_original, attributes_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(productId, name, category, emoji, description, imageUrl, sellerId, isOriginal, attrsJson),
  ];

  for (const v of body.variants) {
    const label = String(v.label || "").trim();
    const price = Math.floor(Number(v.price || 0));
    if (!label || price <= 0) return c.json({ detail: "Har bir variant nomi va narxi bo'lishi shart" }, 422);
    const oldPrice = v.old_price && Number(v.old_price) > price ? Math.floor(Number(v.old_price)) : null;
    const stockQty = Math.max(0, Math.floor(Number(v.stock_qty ?? 0)));
    stmts.push(
      c.env.DB.prepare(
        "INSERT INTO variants (id, product_id, label, color, image_url, price, old_price, stock_qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), productId, label, v.color?.trim() || null, v.image_url?.trim() || null, price, oldPrice, stockQty),
    );
  }
  await c.env.DB.batch(stmts);

  const created = (await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>())!;
  const hydrated = (await hydrateProducts(c.env.DB, [created]))[0];

  if (body.publish_to_channel !== false) {
    const style: PostStyle =
      body.post_style === "premium" || body.post_style === "minimal" ? body.post_style : "sales";
    const snapshot = await buildProductSnapshot(c.env, hydrated, actor.id, style);
    if (snapshot.chat_ids.length) {
      const originUrl = new URL(c.req.url).origin;
      c.executionCtx.waitUntil(publishProductPost(c.env, snapshot, { style, originUrl }));
    }
  }

  return c.json(hydrated);
});

productsRoutes.put("/:productId", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const permErr = await checkStaffPermission(c, actor.id, "can_manage_products");
  if (permErr) return permErr;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const body = (await c.req.json().catch(() => ({}))) as ProductBody;
  if (!Array.isArray(body.variants) || !body.variants.length) {
    return c.json({ detail: "Kamida bitta variant kerak" }, 400);
  }
  const name = String(body.name || "").trim();
  const category = String(body.category || "").trim();
  if (!name || !/^[a-z0-9-]+$/.test(category)) {
    return c.json({ detail: "Mahsulot nomi va kategoriyasi noto'g'ri" }, 422);
  }

  let sellerId = prod.seller_id;
  if (perm.isSuperadmin) {
    if (body.seller_id) {
      const exists = await c.env.DB.prepare("SELECT id FROM admins WHERE id = ?").bind(body.seller_id).first();
      if (!exists) return c.json({ detail: "Sotuvchi topilmadi" }, 400);
    }
    sellerId = body.seller_id || null;
  }

  const nextIsOriginal = body.is_original !== undefined ? (body.is_original ? 1 : 0) : prod.is_original ? 1 : 0;
  const nextAttrsJson =
    body.attributes !== undefined
      ? body.attributes && typeof body.attributes === "object" && !Array.isArray(body.attributes)
        ? JSON.stringify(body.attributes)
        : null
      : (prod.attributes_json ?? null);

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "UPDATE products SET name = ?, category = ?, emoji = ?, description = ?, image_url = ?, seller_id = ?, is_original = ?, attributes_json = ? WHERE id = ?",
    ).bind(name, category, (body.emoji || "👗").trim(), (body.description || "").trim(), body.image_url?.trim() || null, sellerId, nextIsOriginal, nextAttrsJson, productId),
    c.env.DB.prepare(
      "UPDATE order_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM variants WHERE product_id = ?)",
    ).bind(productId),
    c.env.DB.prepare(
      "DELETE FROM cart_items WHERE variant_id IN (SELECT id FROM variants WHERE product_id = ?)",
    ).bind(productId),
    c.env.DB.prepare("DELETE FROM variants WHERE product_id = ?").bind(productId),
  ];

  for (const v of body.variants) {
    const label = String(v.label || "").trim();
    const price = Math.floor(Number(v.price || 0));
    if (!label || price <= 0) return c.json({ detail: "Variant nomi va narxi noto'g'ri" }, 422);
    const oldPrice = v.old_price && Number(v.old_price) > price ? Math.floor(Number(v.old_price)) : null;
    const stockQty = Math.max(0, Math.floor(Number(v.stock_qty ?? 0)));
    stmts.push(
      c.env.DB.prepare(
        "INSERT INTO variants (id, product_id, label, color, image_url, price, old_price, stock_qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(crypto.randomUUID(), productId, label, v.color?.trim() || null, v.image_url?.trim() || null, price, oldPrice, stockQty),
    );
  }
  await c.env.DB.batch(stmts);

  const updated = (await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>())!;
  return c.json((await hydrateProducts(c.env.DB, [updated]))[0]);
});

productsRoutes.delete("/:productId", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE order_items SET variant_id = NULL WHERE variant_id IN (SELECT id FROM variants WHERE product_id = ?)",
    ).bind(productId),
    c.env.DB.prepare("DELETE FROM favorites WHERE product_id = ?").bind(productId),
    c.env.DB.prepare("DELETE FROM cart_items WHERE product_id = ?").bind(productId),
    c.env.DB.prepare("DELETE FROM analytics_events WHERE product_id = ?").bind(productId),
    c.env.DB.prepare("DELETE FROM products WHERE id = ?").bind(productId),
  ]);
  return c.json({ ok: true });
});

productsRoutes.post("/:productId/images", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const body = (await c.req.json().catch(() => ({}))) as { url?: string; position?: number };
  const url = String(body.url || "").trim();
  if (!url) return c.json({ detail: "Rasm URL kerak" }, 422);
  const id = crypto.randomUUID();
  const position = Math.floor(Number(body.position || 0));
  await c.env.DB.prepare("INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)")
    .bind(id, productId, url, position)
    .run();
  return c.json({ id, url, position });
});

productsRoutes.delete("/:productId/images/:imageId", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const imageId = c.req.param("imageId");
  const existing = await c.env.DB.prepare("SELECT id FROM product_images WHERE id = ? AND product_id = ?")
    .bind(imageId, productId)
    .first();
  if (!existing) return c.json({ detail: "Qo'shimcha rasm topilmadi" }, 404);
  await c.env.DB.prepare("DELETE FROM product_images WHERE id = ?").bind(imageId).run();
  return c.json({ ok: true });
});

productsRoutes.post("/:productId/size-guide", async (c) => {
  const actor = await requireSellerOrAdmin(c);
  if (actor instanceof Response) return actor;
  const productId = c.req.param("productId");
  const prod = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  const perm = await ensureCanManageProduct(c.env, prod, actor.id);
  if (perm.error) return c.json({ detail: perm.error }, 403);

  const body = (await c.req.json().catch(() => ({}))) as { content?: string };
  const content = String(body.content || "");
  await c.env.DB.prepare(
    `INSERT INTO product_size_guides (product_id, content) VALUES (?, ?)
     ON CONFLICT(product_id) DO UPDATE SET content = excluded.content`,
  )
    .bind(productId, content)
    .run();
  return c.json({ ok: true, size_guide: content });
});
