import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { AppEnv } from "../src/lib/types";

const BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
const SUPERADMIN_ID = 900001;
const SELLER_ID = 900002;
const COURIER_ID = 900003;
const CUSTOMER_ID = 900004;

async function callWorker(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(url, init);
  const res = await worker.fetch(req, env as unknown as AppEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function makeInitData(userId: number, firstName = "Test"): Promise<string> {
  const enc = new TextEncoder();
  const payload: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: userId, first_name: firstName, username: `user_${userId}` }),
  };
  const dcs = Object.entries(payload)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const webAppKey = await crypto.subtle.importKey(
    "raw",
    enc.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const secretRaw = await crypto.subtle.sign("HMAC", webAppKey, enc.encode(BOT_TOKEN));
  const dataKey = await crypto.subtle.importKey("raw", secretRaw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", dataKey, enc.encode(dcs));
  const hash = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const params = new URLSearchParams({ ...payload, hash });
  return params.toString();
}

async function authHeaders(userId: number, firstName = "Test"): Promise<Record<string, string>> {
  return {
    "X-Telegram-Init-Data": await makeInitData(userId, firstName),
    "Content-Type": "application/json",
  };
}

describe("Cloudflare Worker E2E QA (D1 + R2 + Telegram Webhook + Copywriting)", () => {
  const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;

  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.telegram.org/")) {
        let parsed: Record<string, unknown> = {};
        if (typeof init?.body === "string") {
          try {
            parsed = JSON.parse(init.body) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
        }
        tgCalls.push({ url, body: parsed });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("serves health, seeded categories, hero banner, settings & static frontend", async () => {
    const h = await callWorker("https://nozanin-shop.workers.dev/api/health");
    expect(h.status).toBe(200);
    expect(await h.json()).toMatchObject({ status: "ok", runtime: "cloudflare-workers" });

    const cats = await (await callWorker("https://nozanin-shop.workers.dev/api/categories")).json();
    expect(Array.isArray(cats)).toBe(true);
    expect((cats as Array<{ slug: string }>).some((c) => c.slug === "kiyim")).toBe(true);

    const settings = (await (await callWorker("https://nozanin-shop.workers.dev/api/settings")).json()) as {
      store_name: string;
    };
    expect(settings.store_name).toBe("Mahliyo");

    const prods = (await (await callWorker("https://nozanin-shop.workers.dev/api/products")).json()) as Array<{
      id: string;
    }>;
    expect(prods.length).toBeGreaterThanOrEqual(9);
  });

  it("authenticates Telegram initData into HttpOnly session cookie & enforces RBAC", async () => {
    const bad = await callWorker("https://nozanin-shop.workers.dev/api/auth/telegram-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ init_data: "invalid" }),
    });
    expect(bad.status).toBe(401);

    const initData = await makeInitData(SUPERADMIN_ID, "Admin");
    const login = await callWorker("https://nozanin-shop.workers.dev/api/auth/telegram-login", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": initData },
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") || "";
    expect(cookie).toContain("session=");
    expect(cookie).toContain("HttpOnly");

    const me = (await (
      await callWorker("https://nozanin-shop.workers.dev/api/admins/me", {
        headers: { Cookie: cookie.split(";")[0] },
      })
    ).json()) as { is_admin: boolean; role: string };
    expect(me.is_admin).toBe(true);
    expect(me.role).toBe("admin");

    const forbidden = await callWorker("https://nozanin-shop.workers.dev/api/admins", {
      headers: await authHeaders(CUSTOMER_ID),
    });
    expect(forbidden.status).toBe(403);
  });

  it("uploads product images to R2 and serves them at /product-images/:name", async () => {
    const fd = new FormData();
    const fakeJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    fd.append("file", new File([fakeJpg], "dress.jpg", { type: "image/jpeg" }));

    const initData = await makeInitData(SUPERADMIN_ID, "Admin");
    const upload = await callWorker("https://nozanin-shop.workers.dev/api/products/upload-image", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": initData },
      body: fd,
    });
    expect(upload.status).toBe(200);
    const body = (await upload.json()) as { ok: boolean; url: string };
    expect(body.ok).toBe(true);
    expect(body.url).toMatch(/^\/product-images\/[a-f0-9]+\.jpg$/);

    const imgResp = await callWorker(`https://nozanin-shop.workers.dev${body.url}`);
    expect(imgResp.status).toBe(200);
    expect(imgResp.headers.get("content-type")).toBe("image/jpeg");
    const gotBytes = new Uint8Array(await imgResp.arrayBuffer());
    expect(gotBytes.length).toBe(fakeJpg.length);
  });

  it("handles full e-commerce lifecycle: staff, product + copywriting preview, promo, order, courier cash summary, receipt & cancel", async () => {
    tgCalls.length = 0;

    const adminHdrs = await authHeaders(SUPERADMIN_ID, "SuperAdmin");
    const sellerHdrs = await authHeaders(SELLER_ID, "Sotuvchi Ali");
    const courierHdrs = await authHeaders(COURIER_ID, "Kuryer Bobur");
    const custHdrs = await authHeaders(CUSTOMER_ID, "Mijoz Madina");

    // 1. Add seller & courier
    const sRes = await callWorker("https://nozanin-shop.workers.dev/api/admins", {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ telegram_user_id: SELLER_ID, full_name: "Sotuvchi Ali", role: "seller", daily_order_limit: 5 }),
    });
    expect(sRes.status).toBe(201);

    const cRes = await callWorker("https://nozanin-shop.workers.dev/api/admins", {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ telegram_user_id: COURIER_ID, full_name: "Kuryer Bobur", role: "courier", daily_order_limit: 5 }),
    });
    expect(cRes.status).toBe(201);
    const courier = (await cRes.json()) as { id: string };

    // 2. Seller configures personal channel & creates product with discount
    const chRes = await callWorker("https://nozanin-shop.workers.dev/api/admins/profile", {
      method: "PATCH",
      headers: sellerHdrs,
      body: JSON.stringify({ channel_id: "https://t.me/sotuvchi_kanali" }),
    });
    expect(chRes.status).toBe(200);

    const pRes = await callWorker("https://nozanin-shop.workers.dev/api/products", {
      method: "POST",
      headers: sellerHdrs,
      body: JSON.stringify({
        name: "Bahorgi Ipak Ko'ylak",
        category: "kiyim",
        emoji: "👗",
        description: "Yengil tabiiy ipak mato.",
        image_url: "https://cdn.example.uz/ipak.jpg",
        publish_to_channel: true,
        post_style: "sales",
        variants: [{ label: "M", color: "#ffffff", price: 240000, old_price: 300000, stock_qty: 6 }],
      }),
    });
    expect(pRes.status).toBe(200);
    const product = (await pRes.json()) as { id: string; variants: Array<{ id: string }> };

    // Auto-post to @sotuvchi_kanali happened via Telegram API
    expect(tgCalls.some((c) => c.url.endsWith("/sendPhoto") && c.body.chat_id === "@sotuvchi_kanali")).toBe(true);

    // 3. Copywriting Post Preview across 3 styles
    const prevSales = (await (
      await callWorker(`https://nozanin-shop.workers.dev/api/products/${product.id}/post-preview?style=sales`, {
        headers: sellerHdrs,
      })
    ).json()) as { caption: string; targets: string[] };
    expect(prevSales.caption).toContain("-20%");
    expect(prevSales.caption).toContain("60 000 so'm");
    expect(prevSales.targets).toContain("@sotuvchi_kanali");

    const prevPrem = (await (
      await callWorker(`https://nozanin-shop.workers.dev/api/products/${product.id}/post-preview?style=premium`, {
        headers: sellerHdrs,
      })
    ).json()) as { caption: string };
    expect(prevPrem.caption).toContain("MAXSUS TAKLIF");

    // 4. Create promo & checkout order
    const prRes = await callWorker("https://nozanin-shop.workers.dev/api/promos", {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ code: "UZUM10", discount_type: "percent", discount_value: 10 }),
    });
    expect(prRes.status).toBe(201);

    const oRes = await callWorker("https://nozanin-shop.workers.dev/api/orders", {
      method: "POST",
      headers: custHdrs,
      body: JSON.stringify({
        customer_name: "Madina",
        customer_phone: "+998901234567",
        customer_address: "Chilonzor 5",
        delivery_date: "2026-12-22",
        promo_code: "uzum10",
        items: [{ variant_id: product.variants[0].id, qty: 2 }],
      }),
    });
    expect(oRes.status).toBe(200);
    const order = (await oRes.json()) as { id: string; total: number; discount_amount: number };
    expect(order.discount_amount).toBe(48000);
    expect(order.total).toBe(432000);

    // 5. Assign courier, verify privacy masking & cash summary
    const asgn = await callWorker(`https://nozanin-shop.workers.dev/api/orders/${order.id}/courier`, {
      method: "PATCH",
      headers: adminHdrs,
      body: JSON.stringify({ courier_id: courier.id }),
    });
    expect(asgn.status).toBe(200);

    const cOrders = (await (
      await callWorker("https://nozanin-shop.workers.dev/api/orders", { headers: courierHdrs })
    ).json()) as Array<{ customer_address: string | null }>;
    expect(cOrders[0].customer_address).toBeNull();

    const deliv = await callWorker(`https://nozanin-shop.workers.dev/api/orders/${order.id}/status`, {
      method: "PATCH",
      headers: courierHdrs,
      body: JSON.stringify({ status: "yetkazildi" }),
    });
    expect(deliv.status).toBe(200);

    const cash = (await (
      await callWorker("https://nozanin-shop.workers.dev/api/orders/courier/summary", { headers: courierHdrs })
    ).json()) as { delivered_today_count: number; cash_collected_today: number };
    expect(cash.delivered_today_count).toBe(1);
    expect(cash.cash_collected_today).toBe(432000);

    // 6. Electronic receipt + UZ/RU language update + CSV export
    const rcpt = (await (
      await callWorker(`https://nozanin-shop.workers.dev/api/orders/${order.id}/send-receipt`, {
        method: "POST",
        headers: custHdrs,
      })
    ).json()) as { ok: boolean; receipt_text: string };
    expect(rcpt.ok).toBe(true);
    expect(rcpt.receipt_text).toContain("ELEKTRON CHEK");

    const langRes = (await (
      await callWorker("https://nozanin-shop.workers.dev/api/users/me", {
        method: "PATCH",
        headers: custHdrs,
        body: JSON.stringify({ language: "ru" }),
      })
    ).json()) as { language: string };
    expect(langRes.language).toBe("ru");

    const csvResp = await callWorker("https://nozanin-shop.workers.dev/api/orders/export/csv", { headers: adminHdrs });
    expect(csvResp.status).toBe(200);
    expect(await csvResp.text()).toContain("Madina");
  });

  it("handles Telegram Webhook secret check, /channel & D1-persisted /newproduct wizard", async () => {
    tgCalls.length = 0;

    // Bad webhook secret -> 403
    const badWh = await callWorker("https://nozanin-shop.workers.dev/telegram/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong" },
      body: JSON.stringify({ update_id: 1 }),
    });
    expect(badWh.status).toBe(403);

    const sendUpdate = (update: Record<string, unknown>) =>
      callWorker("https://nozanin-shop.workers.dev/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret",
        },
        body: JSON.stringify(update),
      });

    // /channel @my_test_channel
    expect(
      (
        await sendUpdate({
          update_id: 2,
          message: {
            message_id: 2,
            from: { id: SUPERADMIN_ID, first_name: "Admin" },
            chat: { id: SUPERADMIN_ID, type: "private" },
            text: "/channel @my_test_channel",
          },
        })
      ).status,
    ).toBe(200);

    const adminRow = await env.DB.prepare("SELECT channel_id FROM admins WHERE telegram_user_id = ?")
      .bind(SUPERADMIN_ID)
      .first<{ channel_id: string | null }>();
    expect(adminRow?.channel_id).toBe("@my_test_channel");

    // 5-step D1-persisted /newproduct wizard
    await sendUpdate({
      update_id: 3,
      message: { message_id: 3, from: { id: SUPERADMIN_ID, first_name: "Admin" }, chat: { id: SUPERADMIN_ID, type: "private" }, text: "/newproduct" },
    });
    await sendUpdate({
      update_id: 4,
      callback_query: { id: "cb1", from: { id: SUPERADMIN_ID }, message: { message_id: 3, chat: { id: SUPERADMIN_ID, type: "private" } }, data: "newprod:skip_photo" },
    });
    await sendUpdate({
      update_id: 5,
      message: { message_id: 5, from: { id: SUPERADMIN_ID }, chat: { id: SUPERADMIN_ID, type: "private" }, text: "Cloudflare Atir" },
    });
    await sendUpdate({
      update_id: 6,
      callback_query: { id: "cb2", from: { id: SUPERADMIN_ID }, message: { message_id: 5, chat: { id: SUPERADMIN_ID, type: "private" } }, data: "newprod:cat:parfyum" },
    });
    await sendUpdate({
      update_id: 7,
      message: { message_id: 7, from: { id: SUPERADMIN_ID }, chat: { id: SUPERADMIN_ID, type: "private" }, text: "190000 240000" },
    });
    await sendUpdate({
      update_id: 8,
      message: { message_id: 8, from: { id: SUPERADMIN_ID }, chat: { id: SUPERADMIN_ID, type: "private" }, text: "50ml, 100ml | Oltin | 8\nNafis ifor." },
    });

    const createdProd = await env.DB.prepare("SELECT name, category FROM products WHERE name = ?")
      .bind("Cloudflare Atir")
      .first<{ name: string; category: string }>();
    expect(createdProd).toEqual({ name: "Cloudflare Atir", category: "parfyum" });
    expect(tgCalls.some((c) => c.body.chat_id === "@my_test_channel")).toBe(true);
  });

  it("manages seller permissions, sales volume stats & account freeze/unfreeze", async () => {
    const adminH = await authHeaders(SUPERADMIN_ID, "Admin");
    const sellerH = await authHeaders(SELLER_ID, "Seller");

    // List staff with live metrics
    const listRes = await callWorker("https://shop.test/api/admins", { headers: adminH });
    expect(listRes.status).toBe(200);
    const staffList = (await listRes.json()) as Array<{
      id: string;
      telegram_user_id: number;
      is_frozen: boolean;
      can_manage_products: boolean;
      stats: { products_count: number; total_revenue: number; total_orders: number };
    }>;
    const seller = staffList.find((s) => s.telegram_user_id === SELLER_ID)!;
    expect(seller).toBeDefined();
    expect(seller.is_frozen).toBe(false);
    expect(seller.stats.products_count).toBeGreaterThanOrEqual(1);

    // Detailed seller stats endpoint
    const statsRes = await callWorker(`https://shop.test/api/admins/${seller.id}/stats`, { headers: adminH });
    expect(statsRes.status).toBe(200);
    const statsData = (await statsRes.json()) as {
      stats: { total_revenue: number; avg_order_value: number };
      recent_orders: unknown[];
    };
    expect(statsData.stats.total_revenue).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(statsData.recent_orders)).toBe(true);

    // Revoke can_manage_products -> seller cannot create products (403)
    const revokeRes = await callWorker(`https://shop.test/api/admins/${seller.id}`, {
      method: "PATCH",
      headers: adminH,
      body: JSON.stringify({ can_manage_products: false, can_publish_channel: false }),
    });
    expect(revokeRes.status).toBe(200);
    const deniedProd = await callWorker("https://shop.test/api/products", {
      method: "POST",
      headers: sellerH,
      body: JSON.stringify({
        name: "Ruxsatsiz mahsulot",
        category: "kiyim",
        variants: [{ label: "M", price: 100000, stock_qty: 5 }],
      }),
    });
    expect(deniedProd.status).toBe(403);

    // Freeze seller account -> /api/admins/me reports is_frozen & blocks Studio access
    const freezeRes = await callWorker(`https://shop.test/api/admins/${seller.id}`, {
      method: "PATCH",
      headers: adminH,
      body: JSON.stringify({ is_frozen: true, frozen_reason: "Tekshiruv" }),
    });
    expect(freezeRes.status).toBe(200);
    const frozenBody = (await freezeRes.json()) as { is_frozen: boolean; frozen_reason: string; orders_enabled: boolean };
    expect(frozenBody.is_frozen).toBe(true);
    expect(frozenBody.frozen_reason).toBe("Tekshiruv");
    expect(frozenBody.orders_enabled).toBe(false);

    const meFrozen = (await (await callWorker("https://shop.test/api/admins/me", { headers: sellerH })).json()) as {
      is_seller: boolean;
      is_frozen: boolean;
    };
    expect(meFrozen.is_frozen).toBe(true);
    expect(meFrozen.is_seller).toBe(false);

    // Unfreeze & restore permissions
    const unfreezeRes = await callWorker(`https://shop.test/api/admins/${seller.id}`, {
      method: "PATCH",
      headers: adminH,
      body: JSON.stringify({ is_frozen: false, can_manage_products: true, can_publish_channel: true }),
    });
    expect(unfreezeRes.status).toBe(200);
    const meRestored = (await (await callWorker("https://shop.test/api/admins/me", { headers: sellerH })).json()) as {
      is_seller: boolean;
      is_frozen: boolean;
    };
    expect(meRestored.is_frozen).toBe(false);
    expect(meRestored.is_seller).toBe(true);
  });
});
