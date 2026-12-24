import { parseAttributesJson } from "./category-schemas";
import { getTashkentDateStr, getTashkentDayUtcBounds } from "./telegram";
import type { AdminRow, AppEnv, ProductRow, StoreSettingsRow, VariantRow } from "./types";

export function nowIso(): string {
  return new Date().toISOString();
}

export async function getOrCreateStoreSettings(db: D1Database): Promise<StoreSettingsRow> {
  let row = await db.prepare("SELECT * FROM store_settings WHERE id = 'default'").first<StoreSettingsRow>();
  if (!row) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO store_settings
         (id, store_name, tagline, city, delivery_note, phone, telegram_username, address, work_hours, delivery_fee, free_delivery_from, channel_id)
         VALUES ('default', 'Mahliyo', 'Ayollar kiyimi va nafis parfyumeriya do''koni', 'Toshkent', '1 kunda yetkazish', '+998 90 000 00 00', '@Tez_ShopBot', 'Toshkent sh., Chilonzor tumani', '09:00 – 20:00', 0, 0, '')`,
      )
      .run();
    row = (await db.prepare("SELECT * FROM store_settings WHERE id = 'default'").first<StoreSettingsRow>())!;
  }
  return row;
}

export interface UpsertShopUserInput {
  telegram_user_id: number;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  language?: string | null;
  phone?: string | null;
  saved_address?: string | null;
  saved_latitude?: string | null;
  saved_longitude?: string | null;
  avatar_url?: string | null;
}

export interface ShopUserRow {
  id: string;
  telegram_user_id: number;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  language: string;
  phone: string | null;
  saved_address: string | null;
  saved_latitude: string | null;
  saved_longitude: string | null;
  avatar_url?: string | null;
  created_at: string;
  last_seen_at: string;
}

export async function upsertShopUser(db: D1Database, input: UpsertShopUserInput): Promise<ShopUserRow> {
  const existing = await db
    .prepare("SELECT * FROM shop_users WHERE telegram_user_id = ?")
    .bind(input.telegram_user_id)
    .first<ShopUserRow>();

  const ts = nowIso();
  if (!existing) {
    const id = crypto.randomUUID();
    const lang = input.language === "ru" ? "ru" : "uz";
    await db
      .prepare(
        `INSERT INTO shop_users
         (id, telegram_user_id, first_name, last_name, username, language, phone, saved_address, saved_latitude, saved_longitude, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.telegram_user_id,
        input.first_name?.trim() || null,
        input.last_name?.trim() || null,
        input.username?.trim() || null,
        lang,
        input.phone?.trim() || null,
        input.saved_address?.trim() || null,
        input.saved_latitude ?? null,
        input.saved_longitude ?? null,
        ts,
        ts,
      )
      .run();
  } else {
    const firstName = input.first_name?.trim() ? input.first_name.trim() : existing.first_name;
    const lastName = input.last_name?.trim() ? input.last_name.trim() : existing.last_name;
    const username = input.username?.trim() ? input.username.trim() : existing.username;
    const lang = input.language === "uz" || input.language === "ru" ? input.language : existing.language || "uz";
    const phone = input.phone?.trim() ? input.phone.trim() : existing.phone;
    const savedAddress = input.saved_address?.trim() ? input.saved_address.trim() : existing.saved_address;
    const savedLat = input.saved_latitude !== undefined && input.saved_latitude !== null ? String(input.saved_latitude) : existing.saved_latitude;
    const savedLng = input.saved_longitude !== undefined && input.saved_longitude !== null ? String(input.saved_longitude) : existing.saved_longitude;
    const avatarUrl = input.avatar_url !== undefined ? (input.avatar_url?.trim() || null) : (existing.avatar_url ?? null);

    await db
      .prepare(
        `UPDATE shop_users
         SET first_name = ?, last_name = ?, username = ?, language = ?, phone = ?, saved_address = ?, saved_latitude = ?, saved_longitude = ?, avatar_url = ?, last_seen_at = ?
         WHERE telegram_user_id = ?`,
      )
      .bind(firstName, lastName, username, lang, phone, savedAddress, savedLat, savedLng, avatarUrl, ts, input.telegram_user_id)
      .run();
  }

  return (await db
    .prepare("SELECT * FROM shop_users WHERE telegram_user_id = ?")
    .bind(input.telegram_user_id)
    .first<ShopUserRow>())!;
}

export async function hydrateProducts(db: D1Database, products: ProductRow[], viewerUserId?: number | null) {
  if (!products.length) return [];
  const ids = products.map((p) => p.id);
  const placeholders = ids.map(() => "?").join(",");

  const [variantsRes, ratingsRes, favsRes, sellersRes, catMinRes] = await Promise.all([
    db.prepare(`SELECT * FROM variants WHERE product_id IN (${placeholders})`).bind(...ids).all<VariantRow>(),
    db
      .prepare(
        `SELECT product_id, AVG(stars) AS avg_stars, COUNT(id) AS cnt FROM product_ratings WHERE product_id IN (${placeholders}) GROUP BY product_id`,
      )
      .bind(...ids)
      .all<{ product_id: string; avg_stars: number; cnt: number }>(),
    viewerUserId
      ? db
          .prepare(`SELECT product_id FROM favorites WHERE telegram_user_id = ? AND product_id IN (${placeholders})`)
          .bind(viewerUserId, ...ids)
          .all<{ product_id: string }>()
      : Promise.resolve({ results: [] as Array<{ product_id: string }> }),
    db
      .prepare(
        `SELECT a.id, a.full_name, a.telegram_user_id, a.avatar_url, a.role,
                (SELECT COUNT(p2.id) FROM products p2 WHERE p2.seller_id = a.id) AS products_count
         FROM admins a`,
      )
      .all<{
        id: string;
        full_name: string | null;
        telegram_user_id: number;
        avatar_url: string | null;
        role: string;
        products_count: number;
      }>(),
    db
      .prepare(
        `SELECT p.category, MIN(v.price) AS min_price, COUNT(DISTINCT p.id) AS cat_count
         FROM products p JOIN variants v ON v.product_id = p.id
         WHERE v.price > 0
         GROUP BY p.category`,
      )
      .all<{ category: string; min_price: number; cat_count: number }>(),
  ]);

  const varMap = new Map<string, VariantRow[]>();
  for (const v of variantsRes.results || []) {
    const arr = varMap.get(v.product_id) || [];
    arr.push(v);
    varMap.set(v.product_id, arr);
  }
  const ratingMap = new Map<string, { rating: number; count: number }>();
  for (const r of ratingsRes.results || []) {
    ratingMap.set(r.product_id, {
      rating: Math.round((Number(r.avg_stars) || 0) * 10) / 10,
      count: Number(r.cnt || 0),
    });
  }
  const favSet = new Set((favsRes.results || []).map((f) => f.product_id));
  const sellerMap = new Map(
    (sellersRes.results || []).map((s) => [
      s.id,
      {
        id: s.id,
        name: (s.full_name || "").trim() || `Sotuvchi #${s.telegram_user_id}`,
        avatar_url: s.avatar_url || null,
        role: s.role,
        products_count: Number(s.products_count || 0),
      },
    ]),
  );
  const catMinMap = new Map(
    (catMinRes.results || []).map((c) => [
      c.category,
      { minPrice: Number(c.min_price || 0), count: Number(c.cat_count || 0) },
    ]),
  );

  const nowMs = Date.now();
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  return products.map((p) => {
    const rt = ratingMap.get(p.id) || { rating: 0, count: 0 };
    const vars = varMap.get(p.id) || [];
    const minVarPrice = vars.length ? Math.min(...vars.map((v) => v.price)) : 0;
    const catInfo = catMinMap.get(p.category);
    const isCheapestInCategory = Boolean(
      minVarPrice > 0 &&
        catInfo &&
        catInfo.minPrice > 0 &&
        minVarPrice <= Math.round(catInfo.minPrice * 1.05),
    );
    const createdMs = Date.parse(p.created_at || "");
    const isNew = Number.isFinite(createdMs) ? nowMs - createdMs <= THIRTY_DAYS_MS : false;

    return {
      id: p.id,
      name: p.name,
      category: p.category,
      emoji: p.emoji,
      description: p.description,
      image_url: p.image_url,
      seller_id: p.seller_id,
      seller_info: p.seller_id ? (sellerMap.get(p.seller_id) ?? null) : null,
      is_original: Boolean(p.is_original),
      is_new: isNew,
      is_cheapest_in_category: isCheapestInCategory,
      attributes: parseAttributesJson(p.attributes_json),
      created_at: p.created_at,
      variants: vars,
      rating: rt.rating,
      rating_count: rt.count,
      is_favorite: favSet.has(p.id),
    };
  });
}

export interface OrderRow {
  id: string;
  telegram_user_id: number;
  customer_name: string;
  customer_phone: string;
  customer_address: string;
  delivery_date: string;
  note: string | null;
  total: number;
  status: string;
  payment_method?: string;
  seller_id: string | null;
  courier_id: string | null;
  delivery_latitude: string | null;
  delivery_longitude: string | null;
  courier_collected_at: string | null;
  customer_confirmed_at: string | null;
  created_at: string;
}

export async function hydrateOrders(db: D1Database, orders: OrderRow[], viewerAdmin?: AdminRow | null) {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const placeholders = ids.map(() => "?").join(",");

  const staffIds = Array.from(
    new Set(orders.flatMap((o) => [o.seller_id, o.courier_id]).filter((x): x is string => Boolean(x))),
  );
  const staffPh = staffIds.map(() => "?").join(",");

  const [itemsRes, eventsRes, promosRes, staffRes] = await Promise.all([
    db.prepare(`SELECT * FROM order_items WHERE order_id IN (${placeholders})`).bind(...ids).all<{
      id: string;
      order_id: string;
      product_name: string;
      variant_label: string;
      color: string | null;
      price: number;
      qty: number;
    }>(),
    db
      .prepare(`SELECT * FROM order_status_events WHERE order_id IN (${placeholders}) ORDER BY created_at ASC`)
      .bind(...ids)
      .all<{ id: string; order_id: string; status: string; note: string | null; created_at: string }>(),
    db
      .prepare(`SELECT order_id, code, discount_amount FROM order_promotions WHERE order_id IN (${placeholders})`)
      .bind(...ids)
      .all<{ order_id: string; code: string; discount_amount: number }>(),
    staffIds.length
      ? db.prepare(`SELECT id, full_name FROM admins WHERE id IN (${staffPh})`).bind(...staffIds).all<{
          id: string;
          full_name: string | null;
        }>()
      : Promise.resolve({ results: [] as Array<{ id: string; full_name: string | null }> }),
  ]);

  const itemsMap = new Map<string, Array<Record<string, unknown>>>();
  for (const it of itemsRes.results || []) {
    const arr = itemsMap.get(it.order_id) || [];
    arr.push({
      id: it.id,
      product_name: it.product_name,
      variant_label: it.variant_label,
      color: it.color,
      price: it.price,
      qty: it.qty,
    });
    itemsMap.set(it.order_id, arr);
  }
  const eventsMap = new Map<string, Array<Record<string, unknown>>>();
  for (const ev of eventsRes.results || []) {
    const arr = eventsMap.get(ev.order_id) || [];
    arr.push({ id: ev.id, status: ev.status, note: ev.note, created_at: ev.created_at });
    eventsMap.set(ev.order_id, arr);
  }
  const promoMap = new Map<string, { code: string; discount_amount: number }>();
  for (const pr of promosRes.results || []) {
    promoMap.set(pr.order_id, { code: pr.code, discount_amount: pr.discount_amount });
  }
  const staffMap = new Map<string, string | null>();
  for (const st of staffRes.results || []) {
    staffMap.set(st.id, st.full_name);
  }

  return orders.map((o) => {
    let customerAddress: string | null = o.customer_address;
    let deliveryLat = o.delivery_latitude;
    let deliveryLng = o.delivery_longitude;
    if (viewerAdmin && viewerAdmin.role === "courier") {
      if (viewerAdmin.id === o.courier_id) {
        customerAddress = null;
      } else {
        customerAddress = null;
        deliveryLat = null;
        deliveryLng = null;
      }
    }
    const pr = promoMap.get(o.id);
    return {
      id: o.id,
      telegram_user_id: o.telegram_user_id,
      customer_name: o.customer_name,
      customer_phone: o.customer_phone,
      customer_address: customerAddress,
      delivery_date: o.delivery_date,
      note: o.note,
      total: o.total,
      status: o.status,
      payment_method: o.payment_method || "naqd",
      created_at: o.created_at,
      items: itemsMap.get(o.id) || [],
      status_events: eventsMap.get(o.id) || [],
      promo_code: pr?.code ?? null,
      discount_amount: pr?.discount_amount ?? 0,
      seller_id: o.seller_id,
      seller_name: o.seller_id ? (staffMap.get(o.seller_id) ?? null) : null,
      courier_id: o.courier_id,
      courier_name: o.courier_id ? (staffMap.get(o.courier_id) ?? null) : null,
      delivery_latitude: deliveryLat,
      delivery_longitude: deliveryLng,
    };
  });
}

export async function buildCourierCashSummary(env: AppEnv, courier: AdminRow | null) {
  const day = getTashkentDateStr();
  const { startIso, endIso } = getTashkentDayUtcBounds(day);

  const deliveredRes = courier
    ? await env.DB.prepare(
        "SELECT total, customer_confirmed_at, created_at FROM orders WHERE courier_id = ? AND status = 'yetkazildi'",
      )
        .bind(courier.id)
        .all<{ total: number; customer_confirmed_at: string | null; created_at: string }>()
    : await env.DB.prepare(
        "SELECT total, customer_confirmed_at, created_at FROM orders WHERE courier_id IS NOT NULL AND status = 'yetkazildi'",
      ).all<{ total: number; customer_confirmed_at: string | null; created_at: string }>();

  const deliveredToday = (deliveredRes.results || []).filter((o) => {
    const ts = o.customer_confirmed_at || o.created_at;
    return ts >= startIso && ts < endIso;
  });

  const activeRes = courier
    ? await env.DB.prepare(
        "SELECT total FROM orders WHERE courier_id = ? AND status IN ('yangi', 'tayyor', 'yolda')",
      )
        .bind(courier.id)
        .all<{ total: number }>()
    : await env.DB.prepare(
        "SELECT total FROM orders WHERE courier_id IS NOT NULL AND status IN ('yangi', 'tayyor', 'yolda')",
      ).all<{ total: number }>();

  const activeOrders = activeRes.results || [];
  return {
    date: day,
    courier_id: courier ? courier.id : null,
    courier_name: courier ? courier.full_name : "Barcha kuryerlar",
    delivered_today_count: deliveredToday.length,
    cash_collected_today: deliveredToday.reduce((s, o) => s + Number(o.total || 0), 0),
    active_assigned_count: activeOrders.length,
    cash_expected_active: activeOrders.reduce((s, o) => s + Number(o.total || 0), 0),
  };
}

export function toCsvWithBom(rows: Array<Array<string | number | null | undefined>>): string {
  const escapeCell = (val: string | number | null | undefined): string => {
    const str = String(val ?? "");
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  return "\ufeff" + rows.map((row) => row.map(escapeCell).join(",")).join("\r\n") + "\r\n";
}
