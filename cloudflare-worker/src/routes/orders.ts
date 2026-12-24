import { Hono } from "hono";
import { checkStaffPermission, getAdminRow, isConfiguredAdmin, requireAdmin, requireStaff, requireUser } from "../lib/auth";
import { formatMoney } from "../lib/copywriting";
import {
  buildCourierCashSummary,
  getOrCreateStoreSettings,
  hydrateOrders,
  nowIso,
  toCsvWithBom,
  upsertShopUser,
  type OrderRow,
} from "../lib/db-helpers";
import {
  formatLowStockText,
  getAdminTelegramIds,
  LOW_STOCK_THRESHOLD,
  sendTelegramMessagesBatch,
} from "../lib/telegram";
import type { AdminRow, AppEnv, AppVariables } from "../lib/types";
import { calculateDiscount, findPromoByCode } from "./promos";

export const ordersRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

export const STATUS_LABELS: Record<string, string> = {
  yangi: "Yangi",
  tayyor: "Tayyorlanmoqda",
  yolda: "Yo'lda",
  yetkazildi: "Yetkazildi",
  bekor: "Bekor qilindi",
};

export const PAYMENT_LABELS: Record<string, string> = {
  naqd: "Olganda naqd pulda",
  karta: "Olganda karta orqali",
  click: "Click o‘tkazma (olganda)",
  payme: "Payme o‘tkazma (olganda)",
};

ordersRoutes.post("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;

  const body = (await c.req.json().catch(() => ({}))) as {
    customer_name?: string;
    customer_phone?: string;
    customer_address?: string;
    delivery_date?: string;
    note?: string | null;
    promo_code?: string | null;
    payment_method?: string | null;
    delivery_latitude?: number | string | null;
    delivery_longitude?: number | string | null;
    items?: Array<{ variant_id?: string; qty?: number }>;
  };

  const rawPayment = String(body.payment_method || "naqd").trim().toLowerCase();
  const paymentMethod = ["naqd", "karta", "click", "payme"].includes(rawPayment) ? rawPayment : "naqd";

  const customerName = String(body.customer_name || "").trim();
  const customerPhone = String(body.customer_phone || "").trim();
  const customerAddress = String(body.customer_address || "").trim();
  const deliveryDate = String(body.delivery_date || "").trim();
  if (!customerName || customerPhone.length < 3 || !customerAddress || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) {
    return c.json({ detail: "Mijoz ma'lumotlari yoki yetkazish sanasi noto'g'ri" }, 422);
  }
  if (!Array.isArray(body.items) || !body.items.length) {
    return c.json({ detail: "Savat bo'sh" }, 400);
  }

  interface ResolvedItem {
    variant_id: string;
    product_name: string;
    variant_label: string;
    color: string | null;
    price: number;
    stock_qty: number;
    qty: number;
  }

  const resolved: ResolvedItem[] = [];
  const sellerIds: string[] = [];

  for (const it of body.items) {
    const qty = Math.floor(Number(it.qty || 0));
    if (qty <= 0 || !it.variant_id) return c.json({ detail: "Miqdor yoki variant noto'g'ri" }, 400);

    const row = await c.env.DB.prepare(
      `SELECT v.id, v.label, v.color, v.price, v.stock_qty, p.name AS product_name, p.seller_id
       FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ?`,
    )
      .bind(it.variant_id)
      .first<{
        id: string;
        label: string;
        color: string | null;
        price: number;
        stock_qty: number;
        product_name: string;
        seller_id: string | null;
      }>();
    if (!row) return c.json({ detail: `Variant topilmadi: ${it.variant_id}` }, 400);

    if (row.seller_id) {
      const seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?")
        .bind(row.seller_id)
        .first<AdminRow>();
      if (seller && (seller.is_frozen || !seller.orders_enabled)) {
        return c.json({ detail: `${seller.full_name || "Sotuvchi"} uchun buyurtmalar vaqtincha yopiq` }, 403);
      }
      if (seller && !sellerIds.includes(seller.id)) sellerIds.push(seller.id);
    }

    resolved.push({
      variant_id: row.id,
      product_name: row.product_name,
      variant_label: row.label,
      color: row.color,
      price: row.price,
      stock_qty: row.stock_qty,
      qty,
    });
  }

  if (sellerIds.length > 1) {
    return c.json(
      { detail: "Savatda turli sotuvchilarning mahsulotlari bor. Iltimos, buyurtmalarni alohida bering." },
      400,
    );
  }

  let seller: AdminRow | null = null;
  if (sellerIds.length) {
    seller = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(sellerIds[0]).first<AdminRow>();
    if (seller && seller.daily_order_limit && seller.remaining_order_slots <= 0) {
      return c.json({ detail: `${seller.full_name || "Sotuvchi"} uchun kundalik limit tugagan` }, 400);
    }
  }

  let subtotal = 0;
  const lowStockItems: Array<{ product_name: string; variant_label: string; stock_qty: number }> = [];
  for (const item of resolved) {
    if (item.stock_qty < item.qty) {
      return c.json({ detail: `'${item.product_name}' (${item.variant_label}) uchun yetarli zaxira yo'q` }, 400);
    }
    const nextStock = item.stock_qty - item.qty;
    if (item.stock_qty > LOW_STOCK_THRESHOLD && nextStock <= LOW_STOCK_THRESHOLD) {
      lowStockItems.push({
        product_name: item.product_name,
        variant_label: item.variant_label,
        stock_qty: nextStock,
      });
    }
    subtotal += item.price * item.qty;
  }

  let discountAmount = 0;
  let promoCodeText: string | null = null;
  let promoId: string | null = null;
  if (body.promo_code && body.promo_code.trim()) {
    const promo = await findPromoByCode(c.env.DB, body.promo_code);
    if (!promo || !promo.active) return c.json({ detail: "Promo kod topilmadi yoki faol emas" }, 400);
    if (promo.usage_limit !== null && promo.used_count >= promo.usage_limit) {
      return c.json({ detail: "Promo kod limiti tugagan" }, 400);
    }
    if (promo.expires_at && Date.parse(promo.expires_at) < Date.now()) {
      return c.json({ detail: "Promo kod muddati tugagan" }, 400);
    }
    if (subtotal < promo.min_order_total) {
      return c.json({ detail: `Minimal buyurtma summasi ${promo.min_order_total.toLocaleString("en-US")} so'm` }, 400);
    }
    discountAmount = calculateDiscount(promo, subtotal);
    promoCodeText = promo.code;
    promoId = promo.id;
  }

  const finalTotal = Math.max(0, subtotal - discountAmount);
  const orderId = crypto.randomUUID();
  const createdAt = nowIso();
  const latStr = body.delivery_latitude !== undefined && body.delivery_latitude !== null ? String(body.delivery_latitude) : null;
  const lngStr = body.delivery_longitude !== undefined && body.delivery_longitude !== null ? String(body.delivery_longitude) : null;

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO orders
       (id, telegram_user_id, customer_name, customer_phone, customer_address, delivery_date, note, total, status, payment_method, seller_id, delivery_latitude, delivery_longitude, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'yangi', ?, ?, ?, ?, ?)`,
    ).bind(
      orderId,
      user.id,
      customerName,
      customerPhone,
      customerAddress,
      deliveryDate,
      body.note || null,
      finalTotal,
      paymentMethod,
      seller?.id ?? null,
      latStr,
      lngStr,
      createdAt,
    ),
    c.env.DB.prepare(
      "INSERT INTO order_status_events (id, order_id, status, note, created_at) VALUES (?, ?, 'yangi', 'Buyurtma qabul qilindi', ?)",
    ).bind(crypto.randomUUID(), orderId, createdAt),
    c.env.DB.prepare("DELETE FROM cart_items WHERE telegram_user_id = ?").bind(user.id),
  ];

  for (const item of resolved) {
    stmts.push(
      c.env.DB.prepare("UPDATE variants SET stock_qty = stock_qty - ? WHERE id = ?").bind(item.qty, item.variant_id),
      c.env.DB.prepare(
        "INSERT INTO order_items (id, order_id, variant_id, product_name, variant_label, color, price, qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        crypto.randomUUID(),
        orderId,
        item.variant_id,
        item.product_name,
        item.variant_label,
        item.color,
        item.price,
        item.qty,
      ),
    );
  }

  if (promoId && promoCodeText) {
    stmts.push(
      c.env.DB.prepare("UPDATE promo_codes SET used_count = used_count + 1 WHERE id = ?").bind(promoId),
      c.env.DB.prepare("INSERT INTO order_promotions (id, order_id, code, discount_amount) VALUES (?, ?, ?, ?)").bind(
        crypto.randomUUID(),
        orderId,
        promoCodeText,
        discountAmount,
      ),
    );
  }

  const tgMessages: Array<[number, string]> = [];
  if (seller && seller.daily_order_limit) {
    const nextSlots = Math.max(0, seller.remaining_order_slots - 1);
    stmts.push(c.env.DB.prepare("UPDATE admins SET remaining_order_slots = ? WHERE id = ?").bind(nextSlots, seller.id));
    if (nextSlots === 5) {
      tgMessages.push([seller.telegram_user_id, `⚠️ Sizning kundalik buyurtma slotlaringiz: ${nextSlots}`]);
    }
  }

  await c.env.DB.batch(stmts);
  await upsertShopUser(c.env.DB, {
    telegram_user_id: user.id,
    first_name: customerName || user.first_name,
    last_name: user.last_name,
    username: user.username,
    phone: customerPhone,
    saved_address: customerAddress,
    saved_latitude: latStr,
    saved_longitude: lngStr,
  });

  const createdOrder = (await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>())!;
  const [hydrated] = await hydrateOrders(c.env.DB, [createdOrder]);

  const itemsText = resolved
    .map((i) => `• ${i.product_name} (${i.variant_label}) × ${i.qty} — ${formatMoney(i.price * i.qty)}`)
    .join("\n");
  const discountLine = discountAmount
    ? `\nAsosiy summa: ${formatMoney(subtotal)}\nChegirma: -${formatMoney(discountAmount)}`
    : "";
  const adminText =
    `🛍 Yangi buyurtma!\n\n` +
    `№ ${orderId.slice(0, 8)}\n` +
    `Mijoz: ${customerName}\n` +
    `Telefon: ${customerPhone}\n` +
    `To‘lov turi: ${PAYMENT_LABELS[paymentMethod] || PAYMENT_LABELS.naqd}\n` +
    `Manzil: ${customerAddress}\n` +
    `Yetkazish sanasi: ${deliveryDate}\n\n` +
    `${itemsText}${discountLine}\n\n` +
    `Jami: ${formatMoney(finalTotal)}`;

  const adminIds = await getAdminTelegramIds(c.env);
  for (const aid of adminIds) tgMessages.push([aid, adminText]);
  if (seller && !adminIds.includes(seller.telegram_user_id)) {
    tgMessages.push([seller.telegram_user_id, adminText]);
  }
  const lowText = formatLowStockText(lowStockItems);
  if (lowText) {
    for (const aid of adminIds) tgMessages.push([aid, lowText]);
  }
  tgMessages.push([
    user.id,
    `✅ Buyurtmangiz qabul qilindi!\nBuyurtma raqami: ${orderId.slice(0, 8)}\nYetkazish sanasi: ${deliveryDate}\nSumma: ${formatMoney(finalTotal)}` +
      (discountAmount ? `\nChegirma: -${formatMoney(discountAmount)}` : ""),
  ]);

  c.executionCtx.waitUntil(sendTelegramMessagesBatch(c.env, tgMessages));
  return c.json(hydrated);
});

ordersRoutes.get("", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const staff = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (staff !== null && staff.role === "admin");

  let rows: OrderRow[];
  if (isSuperadmin) {
    rows = (await c.env.DB.prepare("SELECT * FROM orders ORDER BY created_at DESC").all<OrderRow>()).results || [];
  } else if (staff?.role === "courier") {
    rows = (
      await c.env.DB.prepare("SELECT * FROM orders WHERE courier_id = ? ORDER BY created_at DESC")
        .bind(staff.id)
        .all<OrderRow>()
    ).results || [];
  } else if (staff?.role === "seller") {
    rows = (
      await c.env.DB.prepare("SELECT * FROM orders WHERE seller_id = ? ORDER BY created_at DESC")
        .bind(staff.id)
        .all<OrderRow>()
    ).results || [];
  } else {
    rows = (
      await c.env.DB.prepare("SELECT * FROM orders WHERE telegram_user_id = ? ORDER BY created_at DESC")
        .bind(user.id)
        .all<OrderRow>()
    ).results || [];
  }

  return c.json(await hydrateOrders(c.env.DB, rows, isSuperadmin ? null : staff));
});

ordersRoutes.get("/my", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const res = await c.env.DB.prepare("SELECT * FROM orders WHERE telegram_user_id = ? ORDER BY created_at DESC")
    .bind(user.id)
    .all<OrderRow>();
  return c.json(await hydrateOrders(c.env.DB, res.results || []));
});

ordersRoutes.get("/courier/summary", async (c) => {
  const user = await requireStaff(c);
  if (user instanceof Response) return user;
  const staff = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (staff !== null && staff.role === "admin");
  if (staff && staff.role === "courier" && !isSuperadmin) {
    return c.json(await buildCourierCashSummary(c.env, staff));
  }
  if (!isSuperadmin) return c.json({ detail: "Faqat kuryer yoki administrator ko'ra oladi" }, 403);
  const courierId = c.req.query("courier_id");
  const target = courierId
    ? await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(courierId).first<AdminRow>()
    : null;
  return c.json(await buildCourierCashSummary(c.env, target ?? null));
});

ordersRoutes.get("/export/csv", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const res = await c.env.DB.prepare("SELECT * FROM orders ORDER BY created_at DESC").all<OrderRow>();
  const orders = await hydrateOrders(c.env.DB, res.results || []);
  const rows: Array<Array<string | number | null | undefined>> = [
    [
      "Buyurtma ID",
      "Sana",
      "Mijoz",
      "Telefon",
      "Manzil",
      "Yetkazish sanasi",
      "Holat",
      "To'lov",
      "Mahsulotlar",
      "Promo-kod",
      "Chegirma (so'm)",
      "Jami (so'm)",
      "Sotuvchi",
      "Kuryer",
    ],
  ];
  for (const o of orders) {
    const itemsStr = (o.items as Array<{ product_name: string; variant_label: string; qty: number }>)
      .map((it) => `${it.product_name} (${it.variant_label}) x${it.qty}`)
      .join("; ");
    rows.push([
      o.id.slice(0, 8),
      o.created_at.replace("T", " ").slice(0, 16),
      o.customer_name,
      o.customer_phone,
      o.customer_address || "",
      o.delivery_date,
      STATUS_LABELS[o.status] || o.status,
      "Naqd",
      itemsStr,
      o.promo_code || "",
      o.discount_amount || 0,
      o.total,
      o.seller_name || "",
      o.courier_name || "",
    ]);
  }
  return new Response(toCsvWithBom(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="buyurtmalar.csv"',
    },
  });
});

ordersRoutes.get("/:orderId", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?")
    .bind(c.req.param("orderId"))
    .first<OrderRow>();
  if (!order) return c.json({ detail: "Buyurtma topilmadi" }, 404);

  const staff = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (staff !== null && staff.role === "admin");
  const isOwner =
    staff !== null &&
    ((staff.role === "seller" && order.seller_id === staff.id) ||
      (staff.role === "courier" && order.courier_id === staff.id));
  if (order.telegram_user_id !== user.id && !isSuperadmin && !isOwner) {
    return c.json({ detail: "Bu buyurtma sizga tegishli emas" }, 403);
  }
  const [hydrated] = await hydrateOrders(c.env.DB, [order], isSuperadmin ? null : staff);
  return c.json(hydrated);
});

ordersRoutes.post("/:orderId/send-receipt", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?")
    .bind(c.req.param("orderId"))
    .first<OrderRow>();
  if (!order) return c.json({ detail: "Buyurtma topilmadi" }, 404);

  const staff = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (staff !== null && staff.role === "admin");
  const isOwner = staff !== null && staff.role === "seller" && order.seller_id === staff.id;
  if (order.telegram_user_id !== user.id && !isSuperadmin && !isOwner) {
    return c.json({ detail: "Bu buyurtma chekini ko'rish huquqi yo'q" }, 403);
  }

  const [[hydrated], store] = await Promise.all([
    hydrateOrders(c.env.DB, [order]),
    getOrCreateStoreSettings(c.env.DB),
  ]);
  const itemsLines = (hydrated.items as Array<{ product_name: string; variant_label: string; price: number; qty: number }>)
    .map((it) => `• ${it.product_name} (${it.variant_label}) × ${it.qty} = ${formatMoney(it.price * it.qty)}`)
    .join("\n");
  const discountLine = hydrated.discount_amount
    ? `\nPromo-kod (${hydrated.promo_code}): -${formatMoney(hydrated.discount_amount)}`
    : "";
  const receiptText =
    `🧾 ELEKTRON CHEK — ${store.store_name}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `Buyurtma: № ${order.id.slice(0, 8)}\n` +
    `Sana: ${order.created_at.replace("T", " ").slice(0, 16)}\n` +
    `Holat: ${STATUS_LABELS[order.status] || order.status}\n` +
    `Mijoz: ${order.customer_name} (${order.customer_phone})\n` +
    `Manzil: ${order.customer_address}\n` +
    `Yetkazish sanasi: ${order.delivery_date}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `${itemsLines}${discountLine}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `To'lov turi: 💵 Naqd\n` +
    `JAMI: ${formatMoney(order.total)}\n\n` +
    `📞 ${store.phone} · ${store.telegram_username}`;

  c.executionCtx.waitUntil(sendTelegramMessagesBatch(c.env, [[user.id, receiptText]]));
  return c.json({ ok: true, receipt_text: receiptText });
});

ordersRoutes.patch("/:orderId/courier", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const orderId = c.req.param("orderId");
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>();
  if (!order) return c.json({ detail: "Buyurtma topilmadi" }, 404);
  if (["yolda", "yetkazildi", "bekor"].includes(order.status)) {
    return c.json({ detail: "Bu buyurtmaga kuryer biriktirib bo'lmaydi" }, 400);
  }
  const body = (await c.req.json().catch(() => ({}))) as { courier_id?: string | null };
  const courierId = body.courier_id || null;
  if (courierId === order.courier_id) {
    return c.json((await hydrateOrders(c.env.DB, [order]))[0]);
  }

  const tgMessages: Array<[number, string]> = [];
  const stmts: D1PreparedStatement[] = [];
  let courier: AdminRow | null = null;

  if (courierId) {
    courier = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(courierId).first<AdminRow>();
    if (!courier || courier.role !== "courier") return c.json({ detail: "Kurier topilmadi" }, 400);
    if (courier.daily_order_limit && courier.remaining_order_slots <= 0) {
      return c.json({ detail: `${courier.full_name || "Kurier"} uchun kundalik limit tugagan` }, 400);
    }
    if (courier.daily_order_limit) {
      const nextSlots = Math.max(0, courier.remaining_order_slots - 1);
      stmts.push(c.env.DB.prepare("UPDATE admins SET remaining_order_slots = ? WHERE id = ?").bind(nextSlots, courier.id));
      if (nextSlots === 5) {
        tgMessages.push([courier.telegram_user_id, `⚠️ Kundalik buyurtma slotlaringiz: ${nextSlots}`]);
      }
    }
  }

  if (order.courier_id && order.courier_id !== courierId) {
    const prev = await c.env.DB.prepare("SELECT * FROM admins WHERE id = ?").bind(order.courier_id).first<AdminRow>();
    if (prev && prev.daily_order_limit) {
      const restored = Math.min(prev.daily_order_limit, prev.remaining_order_slots + 1);
      stmts.push(c.env.DB.prepare("UPDATE admins SET remaining_order_slots = ? WHERE id = ?").bind(restored, prev.id));
    }
  }

  stmts.push(c.env.DB.prepare("UPDATE orders SET courier_id = ? WHERE id = ?").bind(courier?.id ?? null, orderId));
  await c.env.DB.batch(stmts);

  if (courier) {
    tgMessages.push([courier.telegram_user_id, `🛵 Sizga buyurtma biriktirildi: № ${orderId.slice(0, 8)}. Batafsil: /courier`]);
  }
  if (tgMessages.length) c.executionCtx.waitUntil(sendTelegramMessagesBatch(c.env, tgMessages));

  const updated = (await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>())!;
  return c.json((await hydrateOrders(c.env.DB, [updated]))[0]);
});

ordersRoutes.patch("/:orderId/status", async (c) => {
  const user = await requireStaff(c);
  if (user instanceof Response) return user;
  const permErr = await checkStaffPermission(c, user.id, "can_manage_orders");
  if (permErr) return permErr;
  const orderId = c.req.param("orderId");
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>();
  if (!order) return c.json({ detail: "Buyurtma topilmadi" }, 404);

  const actor = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (actor !== null && actor.role === "admin");
  if (
    !isSuperadmin &&
    (!actor ||
      (actor.role === "seller" && order.seller_id !== actor.id) ||
      (actor.role === "courier" && order.courier_id !== actor.id))
  ) {
    return c.json({ detail: "Bu buyurtma sizga tegishli emas" }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as { status?: string };
  const nextStatus = String(body.status || "");
  if (!STATUS_LABELS[nextStatus]) return c.json({ detail: "Noto'g'ri holat" }, 400);
  if (nextStatus === "bekor") {
    return c.json({ detail: "Bekor qilish uchun buyurtmani bekor qilish tugmasidan foydalaning" }, 400);
  }
  if (order.status === "bekor") {
    return c.json({ detail: "Bekor qilingan buyurtma holatini o'zgartirib bo'lmaydi" }, 400);
  }

  const ts = nowIso();
  const stmts: D1PreparedStatement[] = [
    nextStatus === "yetkazildi"
      ? c.env.DB.prepare("UPDATE orders SET status = ?, customer_confirmed_at = COALESCE(customer_confirmed_at, ?) WHERE id = ?").bind(
          nextStatus,
          ts,
          orderId,
        )
      : c.env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?").bind(nextStatus, orderId),
    c.env.DB.prepare("INSERT INTO order_status_events (id, order_id, status, created_at) VALUES (?, ?, ?, ?)").bind(
      crypto.randomUUID(),
      orderId,
      nextStatus,
      ts,
    ),
  ];
  await c.env.DB.batch(stmts);

  const tgMessages: Array<[number, string]> = [];
  if (nextStatus === "yolda") {
    tgMessages.push([order.telegram_user_id, `🚚 Buyurtmangiz yetkazilmoqda: ${orderId.slice(0, 8)}`]);
  } else if (nextStatus === "yetkazildi") {
    tgMessages.push([order.telegram_user_id, `✅ Buyurtmangiz yetkazildi: ${orderId.slice(0, 8)}`]);
    if (order.seller_id) {
      const s = await c.env.DB.prepare("SELECT telegram_user_id FROM admins WHERE id = ?")
        .bind(order.seller_id)
        .first<{ telegram_user_id: number }>();
      if (s) tgMessages.push([s.telegram_user_id, `✅ Buyurtmangiz yetkazildi: ${orderId.slice(0, 8)}`]);
    }
    if (order.courier_id) {
      const cr = await c.env.DB.prepare("SELECT telegram_user_id FROM admins WHERE id = ?")
        .bind(order.courier_id)
        .first<{ telegram_user_id: number }>();
      if (cr) tgMessages.push([cr.telegram_user_id, `✅ Siz yetkazdingiz: ${orderId.slice(0, 8)}`]);
    }
  } else {
    tgMessages.push([
      order.telegram_user_id,
      `ℹ️ Buyurtmangiz holati o'zgardi: ${orderId.slice(0, 8)}\nYangi holat: ${STATUS_LABELS[nextStatus]}`,
    ]);
  }
  c.executionCtx.waitUntil(sendTelegramMessagesBatch(c.env, tgMessages));

  const updated = (await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>())!;
  return c.json((await hydrateOrders(c.env.DB, [updated], isSuperadmin ? null : actor))[0]);
});

ordersRoutes.post("/:orderId/cancel", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const orderId = c.req.param("orderId");
  const order = await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>();
  if (!order) return c.json({ detail: "Buyurtma topilmadi" }, 404);

  const staff = await getAdminRow(c.env.DB, user.id);
  const isSuperadmin = isConfiguredAdmin(c.env, user.id) || (staff !== null && staff.role === "admin");
  const isOrderSeller = staff !== null && staff.role === "seller" && order.seller_id === staff.id;
  const isCustomer = order.telegram_user_id === user.id;

  if (!isCustomer && !isSuperadmin && !isOrderSeller) {
    return c.json({ detail: "Bu buyurtmani bekor qilish huquqi yo'q" }, 403);
  }
  if (order.status === "bekor" || order.status === "yetkazildi") {
    return c.json({ detail: "Bu buyurtmani bekor qilib bo'lmaydi" }, 400);
  }
  if (!isSuperadmin && Date.now() - Date.parse(order.created_at) > 6 * 3600 * 1000) {
    return c.json({ detail: "Buyurtmani faqat 6 soat ichida bekor qilish mumkin" }, 400);
  }

  const [itemsRes, promoRow] = await Promise.all([
    c.env.DB.prepare("SELECT variant_id, qty FROM order_items WHERE order_id = ?").bind(orderId).all<{
      variant_id: string | null;
      qty: number;
    }>(),
    c.env.DB.prepare("SELECT code FROM order_promotions WHERE order_id = ?").bind(orderId).first<{ code: string }>(),
  ]);

  const stmts: D1PreparedStatement[] = [];
  for (const it of itemsRes.results || []) {
    if (it.variant_id) {
      stmts.push(c.env.DB.prepare("UPDATE variants SET stock_qty = stock_qty + ? WHERE id = ?").bind(it.qty, it.variant_id));
    }
  }
  if (promoRow) {
    stmts.push(
      c.env.DB.prepare("UPDATE promo_codes SET used_count = MAX(0, used_count - 1) WHERE code = ?").bind(promoRow.code),
    );
  }
  if (order.seller_id) {
    stmts.push(
      c.env.DB.prepare(
        "UPDATE admins SET remaining_order_slots = MIN(daily_order_limit, remaining_order_slots + 1) WHERE id = ? AND daily_order_limit > 0",
      ).bind(order.seller_id),
    );
  }
  if (order.courier_id) {
    stmts.push(
      c.env.DB.prepare(
        "UPDATE admins SET remaining_order_slots = MIN(daily_order_limit, remaining_order_slots + 1) WHERE id = ? AND daily_order_limit > 0",
      ).bind(order.courier_id),
    );
  }

  const ts = nowIso();
  stmts.push(
    c.env.DB.prepare("UPDATE orders SET status = 'bekor' WHERE id = ?").bind(orderId),
    c.env.DB.prepare(
      "INSERT INTO order_status_events (id, order_id, status, note, created_at) VALUES (?, ?, 'bekor', 'Buyurtma bekor qilindi', ?)",
    ).bind(crypto.randomUUID(), orderId, ts),
  );
  await c.env.DB.batch(stmts);

  const recipients = new Set<number>([order.telegram_user_id]);
  for (const sid of [order.seller_id, order.courier_id]) {
    if (!sid) continue;
    const p = await c.env.DB.prepare("SELECT telegram_user_id FROM admins WHERE id = ?")
      .bind(sid)
      .first<{ telegram_user_id: number }>();
    if (p) recipients.add(p.telegram_user_id);
  }
  const msg = `❌ Buyurtma bekor qilindi: № ${orderId.slice(0, 8)}`;
  c.executionCtx.waitUntil(
    sendTelegramMessagesBatch(
      c.env,
      Array.from(recipients).map((cid) => [cid, msg]),
    ),
  );

  const updated = (await c.env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first<OrderRow>())!;
  return c.json((await hydrateOrders(c.env.DB, [updated]))[0]);
});
