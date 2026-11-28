import path from "node:path";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";

const env = process.env;
const db = openDb(env.DB_FILE ?? path.join(env.DATA_DIR ?? "data", "rift.db"));
const app = buildApp({
  db,
  adminPassword: env.ADMIN_PASSWORD ?? "",
  allowSignups: env.ALLOW_SIGNUPS !== "0",
  // Set TRUST_PROXY=1 behind nginx/Caddy/Cloudflare so client IPs (rate limits, stream locks) are right.
  trustProxy: env.TRUST_PROXY === "1" || env.TRUST_PROXY === "true",
  logger: { level: env.LOG_LEVEL ?? "info" },
});

if (!env.ADMIN_PASSWORD) app.log.warn("ADMIN_PASSWORD is not set: the admin page is disabled");
await app.listen({ port: Number(env.PORT ?? 8787), host: env.HOST ?? "0.0.0.0" });

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await app.close(); db.close(); process.exit(0); });
