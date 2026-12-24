import type { Context } from "hono";

export interface AppEnv
  extends Omit<
    Env,
    "TIMEZONE" | "DAILY_REPORT_HOUR" | "DAILY_REPORT_MINUTE" | "CORS_ORIGINS" | "ADMIN_TELEGRAM_IDS" | "PRODUCT_CHAT_IDS" | "WEBAPP_URL"
  > {
  IMAGES?: R2Bucket;
  TIMEZONE?: string;
  DAILY_REPORT_HOUR?: string;
  DAILY_REPORT_MINUTE?: string;
  CORS_ORIGINS?: string;
  ADMIN_TELEGRAM_IDS?: string;
  PRODUCT_CHAT_IDS?: string;
  WEBAPP_URL?: string;
  BOT_TOKEN?: string;
  SECRET_KEY?: string;
  WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
}

export interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface AdminRow {
  id: string;
  telegram_user_id: number;
  full_name: string | null;
  role: "admin" | "seller" | "courier";
  orders_enabled: number;
  is_frozen?: number;
  frozen_reason?: string | null;
  can_manage_products?: number;
  can_manage_orders?: number;
  can_publish_channel?: number;
  ad_exchange_opt_in?: number;
  avatar_url?: string | null;
  phone: string | null;
  address: string | null;
  latitude: string | null;
  longitude: string | null;
  daily_order_limit: number;
  remaining_order_slots: number;
  channel_id: string | null;
  added_at: string;
}

export interface StoreSettingsRow {
  id: string;
  store_name: string;
  tagline: string;
  city: string;
  delivery_note: string;
  phone: string;
  telegram_username: string;
  address: string;
  work_hours: string;
  delivery_fee: number;
  free_delivery_from: number;
  channel_id: string;
  updated_at?: string;
}

export interface VariantRow {
  id: string;
  product_id: string;
  label: string;
  color: string | null;
  image_url: string | null;
  price: number;
  old_price: number | null;
  stock_qty: number;
}

export interface ProductRow {
  id: string;
  name: string;
  category: string;
  emoji: string;
  description: string;
  image_url: string | null;
  seller_id: string | null;
  is_original?: number;
  attributes_json?: string | null;
  created_at: string;
}

export interface AppVariables {
  user?: TelegramUser;
}

export type AppContext = Context<{ Bindings: AppEnv; Variables: AppVariables }>;
