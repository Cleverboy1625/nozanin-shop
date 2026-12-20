import { getCookie } from "hono/cookie";
import type { AdminRow, AppContext, AppEnv, TelegramUser } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const INIT_DATA_MAX_AGE_SECONDS = 86400;
export const SESSION_DEFAULT_SECONDS = 7 * 24 * 3600;

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function base64UrlEncode(str: string): string {
  const bytes = encoder.encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): string {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return decoder.decode(bytes);
}

async function hmacSha256(keyBytes: Uint8Array | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(data));
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

export async function verifyInitData(initData: string, botToken: string): Promise<TelegramUser | null> {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    if (!receivedHash) return null;

    const entries: string[] = [];
    params.forEach((value, key) => {
      if (key !== "hash") entries.push(`${key}=${value}`);
    });
    entries.sort();
    const dataCheckString = entries.join("\n");

    const secretKey = await hmacSha256(encoder.encode("WebAppData"), botToken.trim());
    const calculatedHash = toHex(await hmacSha256(secretKey, dataCheckString));

    if (!(await timingSafeEqualStr(calculatedHash, receivedHash.toLowerCase()))) {
      return null;
    }

    const authDate = Number.parseInt(params.get("auth_date") || "0", 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate <= 0 || nowSec - authDate > INIT_DATA_MAX_AGE_SECONDS) {
      return null;
    }

    const userRaw = params.get("user");
    if (!userRaw) return null;
    const user = JSON.parse(userRaw) as TelegramUser;
    if (!user || typeof user.id !== "number") return null;
    return user;
  } catch {
    return null;
  }
}

export async function createSessionToken(
  user: TelegramUser,
  secretKey: string,
  expiresSeconds: number = SESSION_DEFAULT_SECONDS,
): Promise<string> {
  const payload = {
    user,
    exp: Math.floor(Date.now() / 1000) + Math.floor(expiresSeconds),
  };
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const sig = toHex(await hmacSha256(encoder.encode(secretKey), payloadB64));
  return `${payloadB64}.${sig}`;
}

export async function verifySessionToken(token: string, secretKey: string): Promise<TelegramUser | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [payloadB64, sigHex] = parts;
    const expectedSig = toHex(await hmacSha256(encoder.encode(secretKey), payloadB64));
    if (!(await timingSafeEqualStr(expectedSig, sigHex))) return null;

    const payload = JSON.parse(base64UrlDecode(payloadB64)) as { exp?: number; user?: TelegramUser };
    if (!payload.exp || !payload.user || typeof payload.user.id !== "number") return null;
    if (Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload.user;
  } catch {
    return null;
  }
}

export function getAdminIdsFromEnv(env: AppEnv): number[] {
  return String(env.ADMIN_TELEGRAM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map((s) => Number.parseInt(s, 10));
}

export function isConfiguredAdmin(env: AppEnv, telegramUserId: number): boolean {
  return getAdminIdsFromEnv(env).includes(telegramUserId);
}

export function getSecretKey(env: AppEnv): string {
  return (env.SECRET_KEY || env.BOT_TOKEN || "dev-secret").trim();
}

export async function getOptionalUser(c: AppContext): Promise<TelegramUser | null> {
  const cached = c.get("user");
  if (cached) return cached;

  const sessionToken = getCookie(c, "session");
  if (sessionToken) {
    const user = await verifySessionToken(sessionToken, getSecretKey(c.env));
    if (user) {
      c.set("user", user);
      return user;
    }
  }

  const initData = c.req.header("x-telegram-init-data") || "";
  if (initData && c.env.BOT_TOKEN) {
    const user = await verifyInitData(initData, c.env.BOT_TOKEN);
    if (user) {
      c.set("user", user);
      return user;
    }
  }
  return null;
}

export async function getAdminRow(db: D1Database, telegramUserId: number): Promise<AdminRow | null> {
  const row = await db
    .prepare("SELECT * FROM admins WHERE telegram_user_id = ? LIMIT 1")
    .bind(telegramUserId)
    .first<AdminRow>();
  return row ?? null;
}

export async function requireUser(c: AppContext): Promise<TelegramUser | Response> {
  const user = await getOptionalUser(c);
  if (!user) {
    return c.json(
      { detail: "Telegram autentifikatsiyasi muvaffaqiyatsiz (initData yoki session yo'q)" },
      401,
    );
  }
  return user;
}

function frozenResponse(c: AppContext, staff: AdminRow): Response {
  const reason = staff.frozen_reason ? `: ${staff.frozen_reason}` : "";
  return c.json({ detail: `❄️ Hisobingiz administrator tomonidan vaqtincha muzlatilgan${reason}` }, 403);
}

export async function requireAdmin(c: AppContext): Promise<TelegramUser | Response> {
  const userOrRes = await requireUser(c);
  if (userOrRes instanceof Response) return userOrRes;
  if (isConfiguredAdmin(c.env, userOrRes.id)) return userOrRes;
  const admin = await getAdminRow(c.env.DB, userOrRes.id);
  if (admin && admin.role === "admin") {
    if (admin.is_frozen) return frozenResponse(c, admin);
    return userOrRes;
  }
  return c.json({ detail: "Bu amal faqat administratorlar uchun" }, 403);
}

export async function requireSellerOrAdmin(c: AppContext): Promise<TelegramUser | Response> {
  const userOrRes = await requireUser(c);
  if (userOrRes instanceof Response) return userOrRes;
  if (isConfiguredAdmin(c.env, userOrRes.id)) return userOrRes;
  const staff = await getAdminRow(c.env.DB, userOrRes.id);
  if (staff && (staff.role === "admin" || staff.role === "seller")) {
    if (staff.is_frozen) return frozenResponse(c, staff);
    return userOrRes;
  }
  return c.json({ detail: "Bu amal faqat sotuvchi yoki administrator uchun" }, 403);
}

export async function requireStaff(c: AppContext): Promise<TelegramUser | Response> {
  const userOrRes = await requireUser(c);
  if (userOrRes instanceof Response) return userOrRes;
  if (isConfiguredAdmin(c.env, userOrRes.id)) return userOrRes;
  const staff = await getAdminRow(c.env.DB, userOrRes.id);
  if (staff) {
    if (staff.is_frozen) return frozenResponse(c, staff);
    return userOrRes;
  }
  return c.json({ detail: "Bu amal uchun sotuvchi yoki administrator huquqi kerak" }, 403);
}

export type StaffPermissionKey = "can_manage_products" | "can_manage_orders" | "can_publish_channel";

const PERM_ERROR_MESSAGES: Record<StaffPermissionKey, string> = {
  can_manage_products: "Sizda mahsulot qo'shish yoki tahrirlash huquqi o'chirilgan",
  can_manage_orders: "Sizda buyurtmalar holatini boshqarish huquqi o'chirilgan",
  can_publish_channel: "Sizda kanalga post joylash huquqi o'chirilgan",
};

export async function checkStaffPermission(
  c: AppContext,
  userId: number,
  perm: StaffPermissionKey,
): Promise<Response | null> {
  if (isConfiguredAdmin(c.env, userId)) return null;
  const staff = await getAdminRow(c.env.DB, userId);
  if (!staff) return c.json({ detail: "Ruxsat yo'q" }, 403);
  if (staff.is_frozen) return frozenResponse(c, staff);
  if (staff.role === "admin") return null;
  if (staff[perm] === 0) {
    return c.json({ detail: PERM_ERROR_MESSAGES[perm] }, 403);
  }
  return null;
}
