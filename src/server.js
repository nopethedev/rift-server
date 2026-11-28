import { existsSync } from "node:fs";
import path from "node:path";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";

// Read .env from the working folder or next to package.json (Node doesn't do this by itself).
for (const f of [".env", path.join(import.meta.dirname, "..", ".env")]) {
  if (existsSync(f)) { process.loadEnvFile(f); break; }
}

const env = process.env;
const pick = (...names) => names.map((n) => env[n]?.trim()).find((v) => v);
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
// SERVER_PORT / SERVER_IP: what hosting panels (Pterodactyl and similar) hand to the app.
const port = Number(pick("PORT", "SERVER_PORT") ?? 8787);
const host = pick("HOST", "SERVER_IP") ?? "0.0.0.0";
await app.listen({ port, host });
app.log.info(`Rift server ready on ${host}:${port}`);

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await app.close(); db.close(); process.exit(0); });
