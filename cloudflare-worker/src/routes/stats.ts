import { Hono } from "hono";
import { requireAdmin } from "../lib/auth";
import { buildDailyReport, sendDailyReportToAdmins } from "../lib/telegram";
import type { AppEnv, AppVariables } from "../lib/types";

export const statsRoutes = new Hono<{ Bindings: AppEnv; Variables: AppVariables }>();

statsRoutes.get("/today", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  return c.json(await buildDailyReport(c.env));
});

statsRoutes.post("/send-report", async (c) => {
  const admin = await requireAdmin(c);
  if (admin instanceof Response) return admin;
  const report = await sendDailyReportToAdmins(c.env);
  return c.json({ ok: true, report });
});
