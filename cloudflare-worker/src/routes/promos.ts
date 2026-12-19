import { Hono } from "hono";
import { requireAdmin, requireUser } from "../lib/auth";
import type { AppEnv, AppVariables } from "../lib/types";

export interface PromoRow {
  id: string;
  code: string;
  discount_type: "percent" | "fixed";
  discount_value: number;
  min_order_total: number;
  usage_limit: number | null;
  used_count: number;
  active: number;
  expires_at: string | null;
  created_at: string;
}

export function calculateDiscount(promo: Pick<PromoRow, "discount_type" | "discount_value">, orderTotal: number): number {
  if (orderTotal <= 0) return 0;
  if (promo.discount_type === "percent") {
    return Math.min(orderTotal, Math.round((orderTotal * promo.discount_value) / 100));
  }
  return Math.min(promo.discount_value, orderTotal);
}

export async function findPromoByCode(db: D1Database, code: string): Promise<PromoRow | null> {
  const norm = String(code || "").trim().toLowerCase();
  if (!norm) return null;
  const row = await db
    .prepare("SELECT * FROM promo_codes WHERE LOWER(code) = ? LIMIT 1")
    .bind(norm)
    .first<PromoRow>();
  return row ?? null;
}

export const promosRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

promosRoutes.post("/validate", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const body = (await c.req.json().catch(() => ({}))) as { code?: string; order_total?: number };
  const rawCode = String(body.code || "").trim();
  const orderTotal = Math.max(0, Number(body.order_total || 0));
  const promo = await findPromoByCode(c.env.DB, rawCode);

  if (!promo) return c.json({ valid: false, code: rawCode, min_order_total: 0, discount_amount: 0, message: "Kod topilmadi" });
  if (!promo.active) return c.json({ valid: false, code: promo.code, min_order_total: 0, discount_amount: 0, message: "Bu kod faol emas" });
  if (promo.usage_limit !== null && promo.used_count >= promo.usage_limit) {
    return c.json({ valid: false, code: promo.code, min_order_total: 0, discount_amount: 0, message: "Bu kod limit tugagan" });
  }
  if (promo.expires_at && Date.parse(promo.expires_at) < Date.now()) {
    return c.json({ valid: false, code: promo.code, min_order_total: 0, discount_amount: 0, message: "Bu kod muddati tugagan" });
  }
  if (orderTotal < promo.min_order_total) {
    return c.json({
      valid: false,
      code: promo.code,
      min_order_total: promo.min_order_total,
      discount_amount: 0,
      message: `Minimal buyurtma summasi ${promo.min_order_total.toLocaleString("en-US")} so'm`,
    });
  }
  const discount = calculateDiscount(promo, orderTotal);
  return c.json({
    valid: true,
    code: promo.code,
    discount_type: promo.discount_type,
    discount_value: promo.discount_value,
    min_order_total: promo.min_order_total,
    discount_amount: discount,
    message: `Chegirma qo'llanildi: ${discount.toLocaleString("en-US")} so'm`,
  });
});

promosRoutes.get("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const rows = await c.env.DB.prepare("SELECT * FROM promo_codes ORDER BY created_at DESC").all<PromoRow>();
  return c.json(
    (rows.results || []).map((p) => ({
      valid: Boolean(p.active),
      code: p.code,
      discount_type: p.discount_type,
      discount_value: p.discount_value,
      min_order_total: p.min_order_total,
      discount_amount: 0,
      message: p.usage_limit ? `used ${p.used_count}/${p.usage_limit}` : `used ${p.used_count}`,
    })),
  );
});

promosRoutes.post("", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const body = (await c.req.json().catch(() => ({}))) as {
    code?: string;
    discount_type?: string;
    discount_value?: number;
    min_order_total?: number;
    usage_limit?: number | null;
    active?: boolean;
    expires_at?: string | null;
  };
  const code = String(body.code || "").trim().toUpperCase();
  if (!code) return c.json({ detail: "Kod kiritilishi shart" }, 400);
  const dtype = body.discount_type === "fixed" ? "fixed" : "percent";
  const dval = Math.floor(Number(body.discount_value || 0));
  if (dval <= 0 || (dtype === "percent" && dval > 100)) {
    return c.json({ detail: "Chegirma qiymati noto'g'ri (foiz 1-100 oralig'ida)" }, 422);
  }
  const existing = await findPromoByCode(c.env.DB, code);
  if (existing) return c.json({ detail: "Bu kod allaqachon mavjud" }, 409);

  const id = crypto.randomUUID();
  const minTotal = Math.max(0, Math.floor(Number(body.min_order_total || 0)));
  const limit = body.usage_limit ? Math.floor(Number(body.usage_limit)) : null;
  const active = body.active === false ? 0 : 1;

  await c.env.DB.prepare(
    `INSERT INTO promo_codes (id, code, discount_type, discount_value, min_order_total, usage_limit, used_count, active, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(id, code, dtype, dval, minTotal, limit, active, body.expires_at || null)
    .run();

  return c.json(
    {
      valid: Boolean(active),
      code,
      discount_type: dtype,
      discount_value: dval,
      min_order_total: minTotal,
      discount_amount: 0,
      message: "Kod yaratildi",
    },
    201,
  );
});

promosRoutes.delete("/:code", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const promo = await findPromoByCode(c.env.DB, c.req.param("code"));
  if (!promo) return c.json({ detail: "Kod topilmadi" }, 404);
  await c.env.DB.prepare("DELETE FROM promo_codes WHERE id = ?").bind(promo.id).run();
  return c.json({ ok: true });
});
