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
    avatar_url: row.avatar_url || null,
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
    avatar_url?: string | null;
  };
  if (body.language !== undefined && body.language !== "uz" && body.language !== "ru") {
    return c.json({ detail: "Til faqat 'uz' yoki 'ru' bo‘lishi mumkin" }, 422);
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
    avatar_url: body.avatar_url,
  });
  if (body.avatar_url !== undefined) {
    await c.env.DB.prepare("UPDATE admins SET avatar_url = ? WHERE telegram_user_id = ?")
      .bind(body.avatar_url?.trim() || null, user.id)
      .run();
  }
  const stats = await c.env.DB.prepare(
    "SELECT COUNT(id) AS cnt, COALESCE(SUM(total), 0) AS total_spent FROM orders WHERE telegram_user_id = ? AND status != 'bekor'",
  )
    .bind(user.id)
    .first<{ cnt: number; total_spent: number }>();
  return c.json(formatUser(row, Number(stats?.cnt || 0), Number(stats?.total_spent || 0)));
});

usersRoutes.post("/me/avatar", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!file || typeof file === "string") {
    return c.json({ detail: "Rasm faylini tanlang" }, 422);
  }
  const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
  const contentType = file.type || "image/jpeg";
  if (!allowed.has(contentType)) {
    return c.json({ detail: "Faqat JPG, PNG, WebP yoki GIF rasm yuklash mumkin" }, 422);
  }
  const buf = await file.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) {
    return c.json({ detail: "Rasm hajmi 2 MB dan oshmasligi kerak" }, 422);
  }
  const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
  const filename = `avatar_${user.id}_${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const bytes = new Uint8Array(buf);

  if (c.env.IMAGES) {
    await c.env.IMAGES.put(filename, bytes, { httpMetadata: { contentType } });
  } else {
    if (bytes.byteLength > 920 * 1024) {
      return c.json({ detail: "Rasm hajmi juda katta (900 KB gacha kichraytiring)" }, 422);
    }
    await c.env.DB.prepare(
      "INSERT OR REPLACE INTO uploaded_images (filename, content_type, data) VALUES (?, ?, ?)",
    )
      .bind(filename, contentType, bytes)
      .run();
  }

  const url = `/product-images/${filename}`;
  await upsertShopUser(c.env.DB, {
    telegram_user_id: user.id,
    first_name: user.first_name,
    last_name: user.last_name,
    username: user.username,
    avatar_url: url,
  });
  await c.env.DB.prepare("UPDATE admins SET avatar_url = ? WHERE telegram_user_id = ?").bind(url, user.id).run();
  return c.json({ ok: true, avatar_url: url });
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
