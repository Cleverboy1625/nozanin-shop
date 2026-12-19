import { Hono } from "hono";
import { requireAdmin, requireUser } from "../lib/auth";
import { sendAbandonedCartReminders } from "../lib/telegram";
import type { AppEnv, AppVariables } from "../lib/types";

export const analyticsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

analyticsRoutes.post("/event", async (c) => {
  const user = await requireUser(c);
  if (user instanceof Response) return user;
  const body = (await c.req.json().catch(() => ({}))) as { event_type?: string; product_id?: string | null };
  if (body.event_type !== "view" && body.event_type !== "add_to_cart") {
    return c.json({ detail: "Noto'g'ri event turi" }, 400);
  }
  if (body.product_id) {
    const prod = await c.env.DB.prepare("SELECT id FROM products WHERE id = ?").bind(body.product_id).first();
    if (!prod) return c.json({ detail: "Mahsulot topilmadi" }, 404);
  }
  await c.env.DB.prepare(
    "INSERT INTO analytics_events (id, telegram_user_id, event_type, product_id) VALUES (?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), user.id, body.event_type, body.product_id || null)
    .run();
  return c.json({ ok: true });
});

analyticsRoutes.get("/insights", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;

  const [viewedRes, cartedRes, orderedNamesRes, countsRes, ordersCountRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT ae.product_id, p.name, COUNT(ae.id) AS count
       FROM analytics_events ae JOIN products p ON p.id = ae.product_id
       WHERE ae.event_type = 'view'
       GROUP BY ae.product_id, p.name ORDER BY count DESC LIMIT 10`,
    ).all<{ product_id: string; name: string; count: number }>(),
    c.env.DB.prepare(
      `SELECT ae.product_id, p.name, COUNT(ae.id) AS count
       FROM analytics_events ae JOIN products p ON p.id = ae.product_id
       WHERE ae.event_type = 'add_to_cart'
       GROUP BY ae.product_id, p.name ORDER BY count DESC LIMIT 10`,
    ).all<{ product_id: string; name: string; count: number }>(),
    c.env.DB.prepare(
      `SELECT DISTINCT oi.product_name FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.status != 'bekor'`,
    ).all<{ product_name: string }>(),
    c.env.DB.prepare(
      "SELECT event_type, COUNT(id) AS cnt FROM analytics_events GROUP BY event_type",
    ).all<{ event_type: string; cnt: number }>(),
    c.env.DB.prepare("SELECT COUNT(id) AS cnt FROM orders WHERE status != 'bekor'").first<{ cnt: number }>(),
  ]);

  const mostViewed = viewedRes.results || [];
  const mostAdded = cartedRes.results || [];
  const orderedSet = new Set((orderedNamesRes.results || []).map((r) => r.product_name));
  const abandoned = mostViewed.filter((v) => !orderedSet.has(v.name)).slice(0, 10);

  let totalViews = 0;
  let totalCart = 0;
  for (const r of countsRes.results || []) {
    if (r.event_type === "view") totalViews = Number(r.cnt || 0);
    if (r.event_type === "add_to_cart") totalCart = Number(r.cnt || 0);
  }
  const totalOrders = Number(ordersCountRes?.cnt || 0);
  const conversion = totalCart ? Math.round((totalOrders / totalCart) * 1000) / 10 : 0;

  return c.json({
    most_viewed: mostViewed,
    most_added_to_cart: mostAdded,
    most_abandoned: abandoned,
    total_views: totalViews,
    total_add_to_cart: totalCart,
    total_orders: totalOrders,
    conversion_rate: conversion,
  });
});

analyticsRoutes.post("/remind-abandoned-carts", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const idleMinutes = Number(c.req.query("idle_minutes") ?? 120);
  const sent = await sendAbandonedCartReminders(c.env, Number.isFinite(idleMinutes) ? Math.max(0, idleMinutes) : 120);
  return c.json({ ok: true, reminded_users: sent });
});
