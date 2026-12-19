import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { createSessionToken, getSecretKey, SESSION_DEFAULT_SECONDS, verifyInitData } from "../lib/auth";
import type { AppEnv, AppVariables } from "../lib/types";

export const authRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

authRoutes.post("/telegram-login", async (c) => {
  let initData = c.req.header("x-telegram-init-data") || "";
  if (!initData) {
    try {
      const body = (await c.req.json()) as { init_data?: string } | null;
      if (body && typeof body.init_data === "string") initData = body.init_data;
    } catch {
      initData = "";
    }
  }
  const user = await verifyInitData(initData, c.env.BOT_TOKEN || "");
  if (!user) {
    return c.json({ detail: "Telegram init_data validation failed" }, 401);
  }
  const token = await createSessionToken(user, getSecretKey(c.env), SESSION_DEFAULT_SECONDS);
  const url = new URL(c.req.url);
  const isHttps = url.protocol === "https:" || (c.req.header("x-forwarded-proto") || "").toLowerCase() === "https";
  setCookie(c, "session", token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isHttps,
    maxAge: SESSION_DEFAULT_SECONDS,
    path: "/",
  });
  return c.json({ ok: true });
});

authRoutes.post("/logout", (c) => {
  deleteCookie(c, "session", { path: "/" });
  return c.json({ ok: true });
});
