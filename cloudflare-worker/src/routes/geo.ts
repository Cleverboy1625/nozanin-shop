import { Hono } from "hono";
import type { AppEnv, AppVariables } from "../lib/types";

export const geoRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

/**
 * Reverse geocode (lat, lng) into a clean human-readable Uzbek street address via Nominatim.
 * Always returns a usable address even if upstream geocoder times out.
 */
geoRoutes.get("/reverse", async (c) => {
  const lat = Number(c.req.query("lat"));
  const lng = Number(c.req.query("lng"));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return c.json({ detail: "Koordinatalar noto‘g‘ri" }, 422);
  }

  const fallback = `Toshkent (GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)})`;
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&accept-language=uz,ru`;
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "SaroySavdoMiniApp/1.0 (+https://nozanin-shop.dadaxonovoyatillo01.workers.dev)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!resp.ok) {
      return c.json({ ok: true, address: fallback, latitude: lat, longitude: lng, fallback: true });
    }
    const data = (await resp.json().catch(() => null)) as {
      display_name?: string;
      address?: Record<string, string>;
    } | null;

    const a = data?.address || {};
    const city = a.city || a.town || a.village || a.state || "";
    const district = a.city_district || a.suburb || a.borough || a.county || "";
    const road = a.road || a.pedestrian || a.residential || a.neighbourhood || "";
    const house = a.house_number || "";
    const streetPart = [road, house].filter(Boolean).join(", ");
    const parts = [city, district, streetPart].filter((x, i, arr) => Boolean(x) && arr.indexOf(x) === i);
    const cleanAddress = parts.length ? parts.join(", ") : (data?.display_name || fallback);

    return c.json({
      ok: true,
      address: cleanAddress,
      latitude: lat,
      longitude: lng,
      fallback: false,
    });
  } catch {
    return c.json({ ok: true, address: fallback, latitude: lat, longitude: lng, fallback: true });
  }
});
