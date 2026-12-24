import { Hono } from "hono";
import { cors } from "hono/cors";
import { handleTelegramUpdate, setupTelegramWebhookAndMenu, type TelegramUpdate } from "./bot/webhook";
import { requireAdmin, timingSafeEqualStr } from "./lib/auth";
import { securityAndRateLimitMiddleware } from "./lib/rate-limit";
import {
  resetDailyCapacity,
  sendAbandonedCartReminders,
  sendCourierPlans,
  sendDailyReportToAdmins,
} from "./lib/telegram";
import type { AppEnv, AppVariables } from "./lib/types";
import { adminsRoutes } from "./routes/admins";
import { adsRoutes } from "./routes/ads";
import { analyticsRoutes } from "./routes/analytics";
import { authRoutes } from "./routes/auth";
import { cartRoutes } from "./routes/cart";
import { chatRoutes } from "./routes/chat";
import { contentRoutes } from "./routes/content";
import { favoritesRoutes } from "./routes/favorites";
import { geoRoutes } from "./routes/geo";
import { loyaltyRoutes } from "./routes/loyalty";
import { notificationsRoutes } from "./routes/notifications";
import { ordersRoutes } from "./routes/orders";
import { productsRoutes } from "./routes/products";
import { promosRoutes } from "./routes/promos";
import { searchRoutes } from "./routes/search";
import { settingsRoutes } from "./routes/settings";
import { statsRoutes } from "./routes/stats";
import { usersRoutes } from "./routes/users";

export const app = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

app.use("*", securityAndRateLimitMiddleware);

app.use(
  "/api/*",
  cors({
    origin: (origin, c) => {
      const configured = String(c.env.CORS_ORIGINS || "*").trim();
      if (configured === "*") return origin || "*";
      const allowed = configured.split(",").map((s) => s.trim()).filter(Boolean);
      return origin && allowed.includes(origin) ? origin : allowed[0] || "";
    },
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "X-Telegram-Init-Data", "Authorization"],
  }),
);

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      message: "unhandled worker error",
      path: new URL(c.req.url).pathname,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  return c.json({ detail: "Ichki server xatosi" }, 500);
});

app.get("/api/health", (c) => c.json({ status: "ok", runtime: "cloudflare-workers" }));
app.get("/healthz", (c) => c.json({ status: "ok", runtime: "cloudflare-workers" }));

// Mount all REST API routers with 100% parity
app.route("/api/auth", authRoutes);
app.route("/api/admins", adminsRoutes);
app.route("/api/ads", adsRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/api/users", usersRoutes);
app.route("/api/products", productsRoutes);
app.route("/api/orders", ordersRoutes);
app.route("/api/promos", promosRoutes);
app.route("/api/cart", cartRoutes);
app.route("/api/chat", chatRoutes);
app.route("/api/geo", geoRoutes);
app.route("/api/favorites", favoritesRoutes);
app.route("/api/search", searchRoutes);
app.route("/api/stats", statsRoutes);
app.route("/api/analytics", analyticsRoutes);
app.route("/api/notifications", notificationsRoutes);
app.route("/api/loyalty", loyaltyRoutes);
app.route("/api", contentRoutes);

// Admin endpoint to register Telegram Webhook + Commands + Menu Button in 1 click after deploy
app.post("/api/telegram/setup-webhook", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const result = await setupTelegramWebhookAndMenu(c.env, new URL(c.req.url).origin);
  return c.json({ ok: result.webhook, ...result });
});

// Telegram Webhook receiver
app.post("/telegram/webhook", async (c) => {
  if (!c.env.BOT_TOKEN) return c.json({ detail: "Telegram bot sozlanmagan" }, 503);
  if (c.env.WEBHOOK_SECRET) {
    const provided = c.req.header("x-telegram-bot-api-secret-token") || "";
    if (!(await timingSafeEqualStr(provided, c.env.WEBHOOK_SECRET))) {
      return c.json({ detail: "Webhook secret noto'g'ri" }, 403);
    }
  }
  const update = (await c.req.json().catch(() => null)) as TelegramUpdate | null;
  if (!update) return c.json({ detail: "Invalid update" }, 400);
  const originUrl = new URL(c.req.url).origin;
  try {
    await handleTelegramUpdate(c.env, update, originUrl);
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "telegram webhook handler error",
        update_id: update.update_id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  return c.json({ ok: true });
});

// Serve uploaded product images from R2 (if bound) or D1 uploaded_images, falling back to static ASSETS
app.get("/product-images/:filename", async (c) => {
  const filename = c.req.param("filename");
  if (!filename || filename.includes("..") || filename.includes("/")) {
    return c.json({ detail: "Invalid filename" }, 400);
  }
  if (c.env.IMAGES) {
    const obj = await c.env.IMAGES.get(filename);
    if (obj) {
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("etag", obj.httpEtag);
      if (!headers.has("cache-control")) {
        headers.set("cache-control", "public, max-age=31536000, immutable");
      }
      return new Response(obj.body, { headers });
    }
  }
  const dbImg = await c.env.DB.prepare(
    "SELECT content_type, data FROM uploaded_images WHERE filename = ?",
  )
    .bind(filename)
    .first<{ content_type: string; data: number[] | ArrayBuffer }>();
  if (dbImg && dbImg.data) {
    const bytes = dbImg.data instanceof ArrayBuffer ? new Uint8Array(dbImg.data) : new Uint8Array(dbImg.data);
    return new Response(bytes, {
      headers: {
        "Content-Type": dbImg.content_type || "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  }
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ detail: "Rasm topilmadi" }, 404);
});

// Graceful WebSocket ping endpoint (Mini App falls back smoothly without errors)
app.get("/ws/*", (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  server.addEventListener("message", (event) => {
    if (event.data === "ping") server.send("pong");
  });
  return new Response(null, { status: 101, webSocket: client });
});

// Fallback to Cloudflare Workers Static Assets (Uzum Mini App frontend)
app.all("*", (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.json({ detail: "Not Found" }, 404);
});

export default {
  fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): Promise<void> {
    const cron = controller.cron;
    console.log(JSON.stringify({ message: "cron triggered", cron }));
    if (cron === "*/30 * * * *") {
      ctx.waitUntil(sendAbandonedCartReminders(env, 120));
    } else if (cron === "0 16 * * *") {
      // 21:00 Asia/Tashkent (UTC+5)
      ctx.waitUntil(sendDailyReportToAdmins(env));
    } else if (cron === "0 7,19 * * *") {
      // 12:00 and 00:00 Asia/Tashkent (UTC+5)
      ctx.waitUntil(
        (async () => {
          await sendCourierPlans(env);
          const utcHour = new Date(controller.scheduledTime).getUTCHours();
          if (utcHour === 19) await resetDailyCapacity(env);
        })(),
      );
    }
  },
} satisfies ExportedHandler<AppEnv>;
