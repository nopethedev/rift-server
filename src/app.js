// Rift Server: accounts + data sync for Rift Solo, and a shared anonymous cache so apps hit Lavalink nodes less.
import Fastify from "fastify";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword, limiter, newId, newToken, sameSecret, sha256, verifyPassword } from "./auth.js";
import { tx } from "./db.js";

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const HOUR = 3600_000, DAY = 24 * HOUR;

/** Shared cache namespaces and how long the server keeps an entry at most. */
export const CACHE_NS = {
  search: 3 * DAY,     // Lavalink / YouTube search results
  related: 7 * DAY,    // "similar songs" lists
  spotify: 1 * DAY,    // Spotify playlist imports
  mirror: 60 * DAY,    // catalogue track -> its YouTube upload
  lyrics: 30 * DAY,
  artist: 7 * DAY,     // related artists, albums
  stream: 8 * HOUR,    // CDN audio URLs (never past their own expiry)
  ytvideos: 7 * DAY,   // YouTube video-upload searches (alternate recordings)
};
const SYNC_KINDS = new Set(["library", "settings"]);
const MAX_CACHE_VALUE = 256 * 1024;
const MAX_SYNC_DOC = 8 * 1024 * 1024;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const err = (code, message) => Object.assign(new Error(message), { statusCode: code });
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, createdAt: u.created_at });

/** The IP a googlevideo-style URL is locked to (its `ip=` parameter), if any. */
export function boundIp(url) {
  try { return new URL(url).searchParams.get("ip") || null; } catch { return null; }
}
const normIp = (ip) => String(ip ?? "").replace(/^::ffff:/, "");

export function buildApp({ db, adminPassword = "", allowSignups = true, trustProxy = false, logger = false, now = () => Date.now() }) {
  const app = Fastify({ logger, trustProxy, bodyLimit: MAX_SYNC_DOC + 64 * 1024 });
  const authLimit = limiter(20, 10 * 60_000);
  const cacheWriteLimit = limiter(600, 60_000);
  const cacheReadLimit = limiter(3000, 60_000);
  const adminSessions = new Map();
  const stats = { cacheHits: 0, cacheMisses: 0, cacheWrites: 0, startedAt: now() };

  const q = {
    userByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
    userById: db.prepare("SELECT * FROM users WHERE id = ?"),
    insertUser: db.prepare("INSERT INTO users (id, email, name, pass_hash, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)"),
    insertSession: db.prepare("INSERT INTO sessions (token_hash, user_id, device, created_at, last_used) VALUES (?, ?, ?, ?, ?)"),
    session: db.prepare("SELECT s.token_hash, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?"),
    touch: db.prepare("UPDATE sessions SET last_used = ? WHERE token_hash = ?"),
    seen: db.prepare("UPDATE users SET last_seen = ? WHERE id = ?"),
    dropSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    dropSessions: db.prepare("DELETE FROM sessions WHERE user_id = ?"),
    dropUser: db.prepare("DELETE FROM users WHERE id = ?"),
    getDoc: db.prepare("SELECT data, version, updated_at FROM sync_docs WHERE user_id = ? AND kind = ?"),
    docMeta: db.prepare("SELECT kind, version, updated_at, length(data) AS size FROM sync_docs WHERE user_id = ?"),
    putDoc: db.prepare("INSERT INTO sync_docs (user_id, kind, data, version, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, kind) DO UPDATE SET data = excluded.data, version = excluded.version, updated_at = excluded.updated_at"),
    getCache: db.prepare("SELECT value, lock, expires_at FROM cache WHERE ns = ? AND key_hash = ? AND expires_at > ?"),
    hitCache: db.prepare("UPDATE cache SET hits = hits + 1 WHERE ns = ? AND key_hash = ?"),
    putCache: db.prepare("INSERT INTO cache (ns, key_hash, value, lock, size, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ns, key_hash) DO UPDATE SET value = excluded.value, lock = excluded.lock, size = excluded.size, created_at = excluded.created_at, expires_at = excluded.expires_at"),
    pruneCache: db.prepare("DELETE FROM cache WHERE expires_at <= ?"),
  };

  // ---- helpers ----
  function issueSession(user, device) {
    const token = newToken();
    q.insertSession.run(sha256(token), user.id, String(device ?? "").slice(0, 80), now(), now());
    return token;
  }
  function requireUser(req) {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!token) throw err(401, "Sign in first");
    const row = q.session.get(sha256(token));
    if (!row) throw err(401, "Your session ended, sign in again");
    if (row.disabled) throw err(403, "This account is disabled");
    const t = now();
    q.touch.run(t, row.token_hash);
    if (t - row.last_seen > 60_000) q.seen.run(t, row.id);
    return row;
  }
  function requireAdmin(req) {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const exp = adminSessions.get(token);
    if (!exp || exp < now()) { adminSessions.delete(token); throw err(401, "Admin sign-in required"); }
  }
  const ipOf = (req) => normIp(req.ip);

  app.setErrorHandler((e, req, reply) => {
    const code = e.statusCode ?? 500;
    if (code >= 500) req.log.error(e);
    reply.code(code).send({ error: code >= 500 ? "Server error" : e.message });
  });

  // ---- pages ----
  const page = (file) => (req, reply) => reply.type("text/html; charset=utf-8").send(fs.createReadStream(path.join(PUBLIC, file)));
  app.get("/", page("index.html"));
  app.get("/admin", page("admin.html"));
  app.get("/health", async () => ({ ok: true }));
  app.get("/v1/info", async () => ({ name: "rift-server", version: 1, signups: allowSignups, cache: Object.keys(CACHE_NS) }));

  // ---- accounts ----
  app.post("/v1/auth/signup", async (req) => {
    if (!allowSignups) throw err(403, "Sign-ups are closed on this server");
    if (!authLimit(`signup:${ipOf(req)}`)) throw err(429, "Too many attempts, try again later");
    const { email, password, name, device } = req.body ?? {};
    const mail = String(email ?? "").trim().toLowerCase();
    if (!EMAIL.test(mail) || mail.length > 200) throw err(400, "Enter a valid email");
    if (typeof password !== "string" || password.length < 8 || password.length > 200) throw err(400, "Password needs at least 8 characters");
    if (q.userByEmail.get(mail)) throw err(409, "An account with this email already exists");
    const user = { id: newId(), email: mail, name: String(name ?? "").trim().slice(0, 60), created_at: now() };
    q.insertUser.run(user.id, user.email, user.name, hashPassword(password), user.created_at, user.created_at);
    return { token: issueSession(user, device), user: publicUser(user) };
  });

  app.post("/v1/auth/signin", async (req) => {
    const { email, password, device } = req.body ?? {};
    const mail = String(email ?? "").trim().toLowerCase();
    if (!authLimit(`signin:${ipOf(req)}`) || !authLimit(`signin:${mail}`)) throw err(429, "Too many attempts, try again later");
    const user = q.userByEmail.get(mail);
    if (!user || typeof password !== "string" || !verifyPassword(password, user.pass_hash)) throw err(401, "Wrong email or password");
    if (user.disabled) throw err(403, "This account is disabled");
    q.seen.run(now(), user.id);
    return { token: issueSession(user, device), user: publicUser(user) };
  });

  app.post("/v1/auth/signout", async (req) => {
    const u = requireUser(req);
    q.dropSession.run(u.token_hash);
    return { ok: true };
  });

  app.get("/v1/me", async (req) => {
    const u = requireUser(req);
    return { user: publicUser(u), docs: q.docMeta.all(u.id).map((d) => ({ kind: d.kind, version: d.version, updatedAt: d.updated_at, size: d.size })) };
  });

  app.patch("/v1/me", async (req) => {
    const u = requireUser(req);
    const { name, password, newPassword } = req.body ?? {};
    if (typeof name === "string") db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name.trim().slice(0, 60), u.id);
    if (newPassword !== undefined) {
      if (!verifyPassword(String(password ?? ""), u.pass_hash)) throw err(401, "Current password is wrong");
      if (typeof newPassword !== "string" || newPassword.length < 8) throw err(400, "Password needs at least 8 characters");
      tx(db, () => {
        db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(hashPassword(newPassword), u.id);
        db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(u.id, u.token_hash);
      });
    }
    return { user: publicUser(q.userById.get(u.id)) };
  });

  /** Deletes the account and everything synced with it. */
  app.delete("/v1/me", async (req) => {
    const u = requireUser(req);
    q.dropUser.run(u.id);
    return { ok: true };
  });

  // ---- sync: one JSON document per kind, optimistic concurrency on `version` ----
  app.get("/v1/sync/:kind", async (req, reply) => {
    const u = requireUser(req);
    const { kind } = req.params;
    if (!SYNC_KINDS.has(kind)) throw err(404, "Unknown sync document");
    const d = q.getDoc.get(u.id, kind);
    if (!d) return reply.code(404).send({ error: "Nothing synced yet", version: 0 });
    return { version: d.version, updatedAt: d.updated_at, data: JSON.parse(d.data) };
  });

  app.put("/v1/sync/:kind", async (req, reply) => {
    const u = requireUser(req);
    const { kind } = req.params;
    if (!SYNC_KINDS.has(kind)) throw err(404, "Unknown sync document");
    const { baseVersion, data } = req.body ?? {};
    if (data === undefined || data === null || typeof data !== "object") throw err(400, "Missing data");
    const text = JSON.stringify(data);
    if (text.length > MAX_SYNC_DOC) throw err(413, "Library too large to sync");
    return tx(db, () => {
      const cur = q.getDoc.get(u.id, kind);
      const version = cur?.version ?? 0;
      // Someone else (another device) wrote since this client last read: send the newer copy back to merge.
      if (Number(baseVersion ?? 0) !== version) return reply.code(409).send({ error: "Out of date", version, updatedAt: cur?.updated_at, data: cur ? JSON.parse(cur.data) : null });
      const t = now();
      q.putDoc.run(u.id, kind, text, version + 1, t);
      return { version: version + 1, updatedAt: t };
    });
  });

  // ---- shared cache: anonymous (no account, no user id stored), keys kept as hashes ----
  function cacheArgs(req) {
    const ns = req.params.ns;
    if (!(ns in CACHE_NS)) throw err(404, "Unknown cache namespace");
    return ns;
  }
  const keyHash = (ns, key) => sha256(`${ns}\n${key}`);

  function readEntry(ns, key, ip) {
    const row = q.getCache.get(ns, keyHash(ns, String(key)), now());
    // A stream URL locked to an IP only plays from that IP: don't hand it to anyone else.
    if (!row || (row.lock && row.lock !== sha256(ip))) { stats.cacheMisses++; return null; }
    stats.cacheHits++;
    q.hitCache.run(ns, keyHash(ns, String(key)));
    return { value: JSON.parse(row.value), expiresAt: row.expires_at };
  }

  app.get("/v1/cache/:ns", async (req, reply) => {
    const ns = cacheArgs(req);
    if (!cacheReadLimit(ipOf(req))) throw err(429, "Slow down");
    const key = req.query.key;
    if (!key) throw err(400, "Missing key");
    const hit = readEntry(ns, key, ipOf(req));
    if (!hit) return reply.code(404).send({ error: "Not cached" });
    return hit;
  });

  /** Several lookups in one request (the home feed asks for a dozen searches at once). */
  app.post("/v1/cache/:ns/lookup", async (req) => {
    const ns = cacheArgs(req);
    if (!cacheReadLimit(ipOf(req))) throw err(429, "Slow down");
    const keys = (req.body?.keys ?? []).slice(0, 50).map(String);
    const found = {};
    for (const k of keys) { const hit = readEntry(ns, k, ipOf(req)); if (hit) found[k] = hit; }
    return { found };
  });

  app.put("/v1/cache/:ns", async (req) => {
    const ns = cacheArgs(req);
    if (!cacheWriteLimit(ipOf(req))) throw err(429, "Slow down");
    const { key, value, expiresAt } = req.body ?? {};
    if (!key || value === undefined) throw err(400, "Missing key or value");
    const text = JSON.stringify(value);
    if (text.length > MAX_CACHE_VALUE) throw err(413, "Value too large");
    if (Array.isArray(value) && value.length === 0) return { stored: false };
    let lock = null;
    if (ns === "stream") {
      if (typeof value?.url !== "string" || !/^https:\/\//.test(value.url)) throw err(400, "Stream needs an https url");
      const ip = boundIp(value.url);
      if (ip) lock = sha256(normIp(ip));
    }
    const t = now();
    let expires = t + CACHE_NS[ns];
    if (expiresAt) expires = Math.min(expires, Number(expiresAt));
    if (!(expires > t)) return { stored: false };
    q.putCache.run(ns, keyHash(ns, String(key)), text, lock, text.length, t, expires);
    stats.cacheWrites++;
    return { stored: true, expiresAt: expires };
  });

  // ---- admin ----
  app.post("/admin/api/login", async (req) => {
    if (!adminPassword) throw err(403, "Admin is off: set ADMIN_PASSWORD on the server");
    if (!authLimit(`admin:${ipOf(req)}`)) throw err(429, "Too many attempts, try again later");
    if (!sameSecret(req.body?.password ?? "", adminPassword)) throw err(401, "Wrong password");
    const token = newToken();
    adminSessions.set(token, now() + 12 * HOUR);
    return { token };
  });

  app.get("/admin/api/stats", async (req) => {
    requireAdmin(req);
    const t = now();
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    return {
      users: one("SELECT count(*) n FROM users").n,
      activeWeek: one("SELECT count(*) n FROM users WHERE last_seen > ?", t - 7 * DAY).n,
      sessions: one("SELECT count(*) n FROM sessions").n,
      syncBytes: one("SELECT coalesce(sum(length(data)), 0) n FROM sync_docs").n,
      cache: db.prepare("SELECT ns, count(*) entries, coalesce(sum(size), 0) bytes, coalesce(sum(hits), 0) hits FROM cache WHERE expires_at > ? GROUP BY ns ORDER BY ns").all(t),
      expired: one("SELECT count(*) n FROM cache WHERE expires_at <= ?", t).n,
      since: stats.startedAt, hits: stats.cacheHits, misses: stats.cacheMisses, writes: stats.cacheWrites,
    };
  });

  app.get("/admin/api/users", async (req) => {
    requireAdmin(req);
    const search = `%${String(req.query.q ?? "").toLowerCase()}%`;
    const rows = db.prepare(`SELECT u.id, u.email, u.name, u.created_at, u.last_seen, u.disabled,
        (SELECT count(*) FROM sessions s WHERE s.user_id = u.id) sessions,
        (SELECT coalesce(sum(length(data)), 0) FROM sync_docs d WHERE d.user_id = u.id) bytes
      FROM users u WHERE lower(u.email) LIKE ? OR lower(u.name) LIKE ? ORDER BY u.created_at DESC LIMIT 200`).all(search, search);
    return { users: rows };
  });

  app.post("/admin/api/users/:id/disable", async (req) => {
    requireAdmin(req);
    const on = req.body?.disabled !== false;
    tx(db, () => {
      db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(on ? 1 : 0, req.params.id);
      if (on) q.dropSessions.run(req.params.id);
    });
    return { ok: true };
  });

  app.post("/admin/api/users/:id/signout", async (req) => { requireAdmin(req); q.dropSessions.run(req.params.id); return { ok: true }; });
  app.delete("/admin/api/users/:id", async (req) => { requireAdmin(req); q.dropUser.run(req.params.id); return { ok: true }; });

  app.post("/admin/api/cache/clear", async (req) => {
    requireAdmin(req);
    const ns = req.body?.ns;
    const r = ns === "expired" ? q.pruneCache.run(now())
      : ns ? db.prepare("DELETE FROM cache WHERE ns = ?").run(ns)
      : db.prepare("DELETE FROM cache").run();
    return { removed: Number(r.changes) };
  });

  // Hourly clean-up of expired cache entries.
  const timer = setInterval(() => { try { q.pruneCache.run(now()); } catch {} }, HOUR);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
  return app;
}
