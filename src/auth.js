// Passwords: scrypt with a per-user salt. Sessions: random tokens, stored only as SHA-256 hashes.
import crypto from "node:crypto";

const N = 16384, R = 8, P = 1, LEN = 32;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export function verifyPassword(password, stored) {
  const [alg, n, salt, key] = String(stored).split("$");
  if (alg !== "scrypt") return false;
  const want = Buffer.from(key, "base64url");
  const got = crypto.scryptSync(password, Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: R, p: P });
  return crypto.timingSafeEqual(want, got);
}

export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
export const newId = () => crypto.randomUUID();

/** Constant-time string compare (admin password). */
export function sameSecret(a, b) {
  const x = Buffer.from(sha256(String(a))), y = Buffer.from(sha256(String(b)));
  return crypto.timingSafeEqual(x, y);
}

/** Tiny in-memory rate limiter: [limit] hits per [windowMs] per key. */
export function limiter(limit, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; hits.set(key, h); }
    h.n++;
    if (hits.size > 50_000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    return h.n <= limit;
  };
}
