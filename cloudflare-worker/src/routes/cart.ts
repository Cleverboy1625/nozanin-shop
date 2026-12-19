import { Hono } from "hono";
import { requireUser } from "../lib/auth";
import { nowIso } from "../lib/db-helpers";
import type { AppEnv, AppVariables, ProductRow, VariantRow } from "../lib/types";

export const cartRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

interface CartItemRow {
  id: string;
  telegram_user_id: number;
  product_id: string;
  variant_id: string | null;
  qty: number;
}

function formatCartItem(item: CartItemRow, product: ProductRow | null, variant: VariantRow | null) {
  return {
    id: item.id,
    product_id: item.product_id,
    variant_id: item.variant_id,
    qty: item.qty,
    product_name: product?.name ?? null,
    variant_label: variant?.label ?? null,
    color: variant?.color ?? null,
    emoji: product?.emoji ?? "🛍️",
    category: product?.category ?? null,
    price: variant?.price ?? 0,
    max_stock: variant?.stock_qty ?? 0,
    image_url: product?.image_url ?? null,
  };
}

cartRoutes.get("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const rows = await c.env.DB.prepare("SELECT * FROM cart_items WHERE telegram_user_id = ?")
    .bind(user.id)
    .all<CartItemRow>();
  const out = [];
  for (const item of rows.results || []) {
    const product = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?")
      .bind(item.product_id)
      .first<ProductRow>();
    const variant = item.variant_id
      ? await c.env.DB.prepare("SELECT * FROM variants WHERE id = ?").bind(item.variant_id).first<VariantRow>()
      : await c.env.DB.prepare("SELECT * FROM variants WHERE product_id = ? LIMIT 1")
          .bind(item.product_id)
          .first<VariantRow>();
    if (!product || (item.variant_id && !variant)) continue;
    out.push(formatCartItem(item, product, variant ?? null));
  }
  return c.json(out);
});

cartRoutes.post("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const body = (await c.req.json().catch(() => ({}))) as {
    product_id?: string;
    variant_id?: string | null;
    qty?: number;
  };
  const productId = String(body.product_id || "").trim();
  const variantId = body.variant_id ? String(body.variant_id).trim() : null;
  const qty = Math.floor(Number(body.qty ?? 1));
  if (!productId || qty <= 0) return c.json({ detail: "Mahsulot yoki miqdor noto'g'ri" }, 422);

  const product = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(productId).first<ProductRow>();
  if (!product) return c.json({ detail: "Mahsulot topilmadi" }, 404);

  let variant: VariantRow | null = null;
  if (variantId) {
    variant = await c.env.DB.prepare("SELECT * FROM variants WHERE id = ?").bind(variantId).first<VariantRow>();
    if (!variant || variant.product_id !== product.id) {
      return c.json({ detail: "Variant noto'g'ri" }, 400);
    }
  }

  const existing = variantId
    ? await c.env.DB.prepare(
        "SELECT * FROM cart_items WHERE telegram_user_id = ? AND product_id = ? AND variant_id = ?",
      )
        .bind(user.id, productId, variantId)
        .first<CartItemRow>()
    : await c.env.DB.prepare(
        "SELECT * FROM cart_items WHERE telegram_user_id = ? AND product_id = ? AND variant_id IS NULL",
      )
        .bind(user.id, productId)
        .first<CartItemRow>();

  const ts = nowIso();
  if (existing) {
    const maxQty = variant ? variant.stock_qty : 999;
    const nextQty = Math.min(existing.qty + qty, Math.max(1, maxQty));
    await c.env.DB.prepare("UPDATE cart_items SET qty = ?, reminded_at = NULL, updated_at = ? WHERE id = ?")
      .bind(nextQty, ts, existing.id)
      .run();
    return c.json(formatCartItem({ ...existing, qty: nextQty }, product, variant));
  }

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO cart_items (id, telegram_user_id, product_id, variant_id, qty, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, user.id, productId, variantId, qty, ts, ts)
    .run();

  return c.json(formatCartItem({ id, telegram_user_id: user.id, product_id: productId, variant_id: variantId, qty }, product, variant));
});

cartRoutes.patch("/:cartItemId", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const id = c.req.param("cartItemId");
  const body = (await c.req.json().catch(() => ({}))) as { qty?: number };
  const qty = Math.floor(Number(body.qty || 0));
  if (qty <= 0) return c.json({ detail: "Miqdor 1 dan katta bo'lishi kerak" }, 422);

  const existing = await c.env.DB.prepare(
    "SELECT id FROM cart_items WHERE id = ? AND telegram_user_id = ?",
  )
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ detail: "Mahsulot savatda topilmadi" }, 404);

  await c.env.DB.prepare("UPDATE cart_items SET qty = ?, reminded_at = NULL, updated_at = ? WHERE id = ?")
    .bind(qty, nowIso(), id)
    .run();
  return c.json({ ok: true });
});

cartRoutes.delete("/:cartItemId", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const id = c.req.param("cartItemId");
  const existing = await c.env.DB.prepare(
    "SELECT id FROM cart_items WHERE id = ? AND telegram_user_id = ?",
  )
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ detail: "Mahsulot savatda topilmadi" }, 404);
  await c.env.DB.prepare("DELETE FROM cart_items WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

cartRoutes.delete("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM cart_items WHERE telegram_user_id = ?").bind(user.id).run();
  return c.json({ ok: true });
});
