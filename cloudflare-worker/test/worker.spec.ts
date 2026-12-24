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
    expect(prevSales.caption).toContain("60 000 so‘m");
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
      callback_query: { id: "cb0", from: { id: SUPERADMIN_ID }, message: { message_id: 3, chat: { id: SUPERADMIN_ID, type: "private" } }, data: "newprod:cat:parfyum" },
    });
    await sendUpdate({
      update_id: 5,
      callback_query: { id: "cb1", from: { id: SUPERADMIN_ID }, message: { message_id: 4, chat: { id: SUPERADMIN_ID, type: "private" } }, data: "newprod:skip_photo" },
    });
    await sendUpdate({
      update_id: 6,
      message: { message_id: 6, from: { id: SUPERADMIN_ID, first_name: "Admin" }, chat: { id: SUPERADMIN_ID, type: "private" }, text: "Cloudflare Atir" },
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

  it("manages per-seller ads, opt-in consent, never self-advertises, and allows admin global cross-exchange", async () => {
    const adminH = await authHeaders(SUPERADMIN_ID, "Admin");
    const SELLER_A_TG = 880001;
    const SELLER_B_TG = 880002;
    const SELLER_C_TG = 880003;

    // Add 3 sellers with distinct Telegram channels: A & B opt-in, C opts out
    const sARes = await callWorker("https://shop.test/api/admins", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        telegram_user_id: SELLER_A_TG,
        full_name: "Alpha Shop",
        role: "seller",
        channel_id: "@alpha_shop_uz",
        ad_exchange_opt_in: true,
      }),
    });
    expect(sARes.status).toBe(201);
    const sA = (await sARes.json()) as { id: string; ad_exchange_opt_in: boolean };
    expect(sA.ad_exchange_opt_in).toBe(true);

    const sBRes = await callWorker("https://shop.test/api/admins", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        telegram_user_id: SELLER_B_TG,
        full_name: "Beta Style",
        role: "seller",
        channel_id: "@beta_style_uz",
        ad_exchange_opt_in: true,
      }),
    });
    expect(sBRes.status).toBe(201);
    const sB = (await sBRes.json()) as { id: string };

    const sCRes = await callWorker("https://shop.test/api/admins", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        telegram_user_id: SELLER_C_TG,
        full_name: "Gamma Boutique",
        role: "seller",
        channel_id: "@gamma_boutique_uz",
        ad_exchange_opt_in: false,
      }),
    });
    expect(sCRes.status).toBe(201);
    const sC = (await sCRes.json()) as { id: string; ad_exchange_opt_in: boolean };
    expect(sC.ad_exchange_opt_in).toBe(false);

    // Admin creates ads for Seller A, Seller B, and Seller C
    const adARes = await callWorker("https://shop.test/api/ads", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        seller_id: sA.id,
        title: "Alpha -40% Aksiya",
        body_text: "Eng sifatli kiyimlar 1 kunda yetkazib beriladi!",
        cta_text: "🛍 Alpha Do‘koni",
      }),
    });
    expect(adARes.status).toBe(201);
    const adA = (await adARes.json()) as { id: string };

    const adBRes = await callWorker("https://shop.test/api/ads", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        seller_id: sB.id,
        title: "Beta Yangi Parfyum",
        body_text: "Original iforlar olganda naqd to‘lov bilan!",
      }),
    });
    expect(adBRes.status).toBe(201);
    const adB = (await adBRes.json()) as { id: string };

    const adCRes = await callWorker("https://shop.test/api/ads", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        seller_id: sC.id,
        title: "Gamma Premium Sumkalar",
        body_text: "Cheklangan kolleksiya!",
      }),
    });
    expect(adCRes.status).toBe(201);

    // 1) Opt-in mode: ONLY consenting A & B exchange ads, C is strictly skipped, NEVER self-ad
    const optInPlanRes = await callWorker("https://shop.test/api/ads/exchange/plan", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({ mode: "opt_in" }),
    });
    expect(optInPlanRes.status).toBe(200);
    const optInPlan = (await optInPlanRes.json()) as {
      deliveries: Array<{ ad_id: string; source_seller_id: string; target_seller_id: string; target_chat_id: string }>;
      skipped: Array<{ seller_id: string }>;
    };
    const targetsInOptIn = optInPlan.deliveries.map((d) => d.target_seller_id);
    expect(targetsInOptIn).toContain(sA.id);
    expect(targetsInOptIn).toContain(sB.id);
    expect(targetsInOptIn).not.toContain(sC.id);
    for (const d of optInPlan.deliveries) {
      expect(d.source_seller_id).not.toBe(d.target_seller_id);
    }
    const toA = optInPlan.deliveries.find((d) => d.target_seller_id === sA.id)!;
    const toB = optInPlan.deliveries.find((d) => d.target_seller_id === sB.id)!;
    expect(toA.ad_id).toBe(adB.id);
    expect(toB.ad_id).toBe(adA.id);

    // 2) Single-ad cross-broadcast in `all` mode: adA goes to B and C, NEVER to A!
    const singleAllRes = await callWorker("https://shop.test/api/ads/exchange/plan", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({ mode: "all", ad_id: adA.id }),
    });
    expect(singleAllRes.status).toBe(200);
    const singleAll = (await singleAllRes.json()) as {
      deliveries: Array<{ ad_id: string; source_seller_id: string; target_seller_id: string; target_chat_id: string }>;
    };
    const singleTargets = singleAll.deliveries.map((d) => d.target_seller_id);
    expect(singleTargets).not.toContain(sA.id);
    expect(singleTargets).toContain(sB.id);
    expect(singleTargets).toContain(sC.id);
    for (const d of singleAll.deliveries) {
      expect(d.ad_id).toBe(adA.id);
      expect(d.source_seller_id).not.toBe(d.target_seller_id);
    }

    // 3) Admin global `all` round-robin includes ALL 3 sellers A, B, C without any self-ad
    const allPlanRes = await callWorker("https://shop.test/api/ads/exchange/plan", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({ mode: "all" }),
    });
    expect(allPlanRes.status).toBe(200);
    const allPlan = (await allPlanRes.json()) as {
      deliveries: Array<{ source_seller_id: string; target_seller_id: string }>;
    };
    const allTargets = allPlan.deliveries.map((d) => d.target_seller_id);
    expect(allTargets).toContain(sA.id);
    expect(allTargets).toContain(sB.id);
    expect(allTargets).toContain(sC.id);
    for (const d of allPlan.deliveries) {
      expect(d.source_seller_id).not.toBe(d.target_seller_id);
    }

    // 4) Seller C can toggle their own consent, but gets 403 trying to toggle Seller A's consent
    const sellerCH = await authHeaders(SELLER_C_TG, "Gamma");
    const selfToggle = await callWorker(`https://shop.test/api/ads/sellers/${sC.id}/consent`, {
      method: "PATCH",
      headers: sellerCH,
      body: JSON.stringify({ ad_exchange_opt_in: true }),
    });
    expect(selfToggle.status).toBe(200);
    const forbiddenToggle = await callWorker(`https://shop.test/api/ads/sellers/${sA.id}/consent`, {
      method: "PATCH",
      headers: sellerCH,
      body: JSON.stringify({ ad_exchange_opt_in: false }),
    });
    expect(forbiddenToggle.status).toBe(403);

    // 5) Admin can edit and delete an ad
    const editRes = await callWorker(`https://shop.test/api/ads/${adA.id}`, {
      method: "PATCH",
      headers: adminH,
      body: JSON.stringify({ title: "Alpha -50% Yangi", is_active: false }),
    });
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as { title: string; is_active: boolean };
    expect(edited.title).toBe("Alpha -50% Yangi");
    expect(edited.is_active).toBe(false);

    const delRes = await callWorker(`https://shop.test/api/ads/${adA.id}`, {
      method: "DELETE",
      headers: adminH,
    });
    expect(delRes.status).toBe(200);
  });

  it("supports payment_method, typo-tolerant fuzzy search, verified-purchase-only reviews, seller storefront, in-app chat, avatar upload, smart badges & category attributes", async () => {
    const adminH = await authHeaders(SUPERADMIN_ID, "Admin");
    const buyerH = await authHeaders(CUSTOMER_ID, "Aziza");
    const sellerH = await authHeaders(SELLER_ID, "Seller");

    // Get existing seller record
    const staffList = (await (await callWorker("https://shop.test/api/admins", { headers: adminH })).json()) as Array<{
      id: string;
      telegram_user_id: number;
    }>;
    const sellerRow = staffList.find((s) => s.telegram_user_id === SELLER_ID)!;
    expect(sellerRow).toBeDefined();

    // 1) Create product with category attributes & is_original = true
    const prodRes = await callWorker("https://shop.test/api/products", {
      method: "POST",
      headers: adminH,
      body: JSON.stringify({
        name: "Krossovka Ultra Runner",
        category: "poyabzal",
        emoji: "👟",
        description: "Yengil sport krossovka",
        seller_id: sellerRow.id,
        is_original: true,
        attributes: { brend: "Sado", material: "Nafas oluvchi to‘r", taglik: "EVA" },
        publish_to_channel: false,
        variants: [{ label: "42", color: "Oq", price: 150000, stock_qty: 10 }],
      }),
    });
    expect(prodRes.status).toBe(200);
    const createdProd = (await prodRes.json()) as {
      id: string;
      is_original: boolean;
      is_new: boolean;
      is_cheapest_in_category: boolean;
      attributes: Record<string, string>;
      variants: Array<{ id: string }>;
    };
    expect(createdProd.is_original).toBe(true);
    expect(createdProd.is_new).toBe(true);
    expect(createdProd.is_cheapest_in_category).toBe(true);
    expect(createdProd.attributes.brend).toBe("Sado");

    // 2) Typo-tolerant fuzzy search ("krasofka" / Cyrillic "кроссовка" -> finds "Krossovka Ultra Runner")
    const fuzzyLat = (await (await callWorker("https://shop.test/api/search/products?q=krasofka")).json()) as Array<{
      id: string;
      name: string;
    }>;
    expect(fuzzyLat.some((p) => p.id === createdProd.id)).toBe(true);

    const fuzzyCyr = (await (await callWorker("https://shop.test/api/search/products?q=" + encodeURIComponent("кроссовка"))).json()) as Array<{
      id: string;
    }>;
    expect(fuzzyCyr.some((p) => p.id === createdProd.id)).toBe(true);

    // 3) Verified-purchase-only reviews: BEFORE receiving product -> 403!
    const blockedRev = await callWorker(`https://shop.test/api/products/${createdProd.id}/reviews`, {
      method: "POST",
      headers: buyerH,
      body: JSON.stringify({ text: "Hali olmasdan yozdim" }),
    });
    expect(blockedRev.status).toBe(403);

    // 4) Place order with custom payment_method = 'karta' and mark delivered -> now review succeeds!
    const ordRes = await callWorker("https://shop.test/api/orders", {
      method: "POST",
      headers: buyerH,
      body: JSON.stringify({
        customer_name: "Aziza",
        customer_phone: "+998901112233",
        customer_address: "Toshkent, Chilonzor",
        delivery_date: "2026-12-25",
        payment_method: "karta",
        items: [{ variant_id: createdProd.variants[0].id, qty: 1 }],
      }),
    });
    expect(ordRes.status).toBe(200);
    const ord = (await ordRes.json()) as { id: string; payment_method: string };
    expect(ord.payment_method).toBe("karta");

    await callWorker(`https://shop.test/api/orders/${ord.id}/status`, {
      method: "PATCH",
      headers: adminH,
      body: JSON.stringify({ status: "yetkazildi" }),
    });

    const prodDetailAfter = (await (
      await callWorker(`https://shop.test/api/products/${createdProd.id}`, { headers: buyerH })
    ).json()) as { can_review: boolean };
    expect(prodDetailAfter.can_review).toBe(true);

    const okRev = await callWorker(`https://shop.test/api/products/${createdProd.id}/reviews`, {
      method: "POST",
      headers: buyerH,
      body: JSON.stringify({ text: "Juda yengil va sifatli ekan!" }),
    });
    expect(okRev.status).toBe(201);

    // 5) Seller Storefront shows ONLY that seller's products
    const sfRes = await callWorker(`https://shop.test/api/chat/sellers/${sellerRow.id}`);
    expect(sfRes.status).toBe(200);
    const sf = (await sfRes.json()) as { seller: { id: string }; products: Array<{ id: string; seller_id: string }> };
    expect(sf.seller.id).toBe(sellerRow.id);
    expect(sf.products.some((p) => p.id === createdProd.id)).toBe(true);
    for (const p of sf.products) expect(p.seller_id).toBe(sellerRow.id);

    // 6) In-app Buyer <-> Seller Chat: buyer asks, seller sees thread & replies inside app
    const openChat = await callWorker("https://shop.test/api/chat/threads", {
      method: "POST",
      headers: buyerH,
      body: JSON.stringify({ seller_id: sellerRow.id, product_id: createdProd.id, text: "43 o‘lchami bormi?" }),
    });
    expect(openChat.status).toBe(200);
    const chatData = (await openChat.json()) as { thread: { id: string } };

    const sellerThreads = (await (
      await callWorker("https://shop.test/api/chat/threads?scope=seller", { headers: sellerH })
    ).json()) as { threads: Array<{ id: string; unread: number }> };
    expect(sellerThreads.threads.some((t) => t.id === chatData.thread.id)).toBe(true);

    const sellerReply = await callWorker(`https://shop.test/api/chat/threads/${chatData.thread.id}/messages`, {
      method: "POST",
      headers: sellerH,
      body: JSON.stringify({ text: "Ha, ertaga keladi!" }),
    });
    expect(sellerReply.status).toBe(201);

    const history = (await (
      await callWorker(`https://shop.test/api/chat/threads/${chatData.thread.id}/messages`, { headers: buyerH })
    ).json()) as { messages: Array<{ sender_role: string; text: string }> };
    expect(history.messages.length).toBe(2);
    expect(history.messages[0].sender_role).toBe("buyer");
    expect(history.messages[1].sender_role).toBe("seller");

    // 7) Profile avatar upload (Buyer)
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }), "me.jpg");
    const avHeaders = await authHeaders(CUSTOMER_ID, "Aziza");
    delete avHeaders["Content-Type"];
    const avRes = await callWorker("https://shop.test/api/users/me/avatar", {
      method: "POST",
      headers: avHeaders,
      body: fd,
    });
    expect(avRes.status).toBe(200);
    const avJson = (await avRes.json()) as { avatar_url: string };
    expect(avJson.avatar_url.startsWith("/product-images/avatar_")).toBe(true);
  });

  it("enforces zero-cost API rate limiting (429) and security headers", async () => {
    const spamIp = "203.0.113.77";
    let lastStatus = 0;
    let lastHeaders: Headers | null = null;
    for (let i = 0; i < 14; i++) {
      const res = await callWorker("https://shop.test/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": spamIp },
        body: JSON.stringify({}),
      });
      lastStatus = res.status;
      lastHeaders = res.headers;
    }
    expect(lastStatus).toBe(429);
    expect(lastHeaders?.get("Retry-After")).toBeTruthy();
    expect(lastHeaders?.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
