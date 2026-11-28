import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp, boundIp } from "../src/app.js";
import { openDb } from "../src/db.js";

function setup(opts = {}) {
  let clock = 1_000_000;
  const app = buildApp({ db: openDb(":memory:"), adminPassword: "hunter22", now: () => clock, ...opts });
  const call = async (method, url, body, token, ip = "1.2.3.4") => {
    const r = await app.inject({ method, url, payload: body, headers: token ? { authorization: `Bearer ${token}` } : {}, remoteAddress: ip });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { app, call, tick: (ms) => { clock += ms; } };
}

test("sign up, sign in, wrong password, sign out", async () => {
  const { call } = setup();
  const up = await call("POST", "/v1/auth/signup", { email: "Me@Example.com", password: "longenough", name: "Me" });
  assert.equal(up.status, 200);
  assert.equal(up.body.user.email, "me@example.com");
  assert.equal((await call("POST", "/v1/auth/signup", { email: "me@example.com", password: "longenough" })).status, 409);
  assert.equal((await call("POST", "/v1/auth/signup", { email: "x@y.z", password: "short" })).status, 400);
  assert.equal((await call("POST", "/v1/auth/signin", { email: "me@example.com", password: "nope-nope" })).status, 401);
  const inn = await call("POST", "/v1/auth/signin", { email: "me@example.com", password: "longenough" });
  assert.equal(inn.status, 200);
  assert.equal((await call("GET", "/v1/me", null, inn.body.token)).body.user.name, "Me");
  await call("POST", "/v1/auth/signout", {}, inn.body.token);
  assert.equal((await call("GET", "/v1/me", null, inn.body.token)).status, 401);
  // The first session still works.
  assert.equal((await call("GET", "/v1/me", null, up.body.token)).status, 200);
});

test("sync keeps versions and refuses stale writes with the newer copy", async () => {
  const { call } = setup();
  const { token } = (await call("POST", "/v1/auth/signup", { email: "a@b.co", password: "password1" })).body;
  assert.equal((await call("GET", "/v1/sync/library", null, token)).status, 404);
  const w1 = await call("PUT", "/v1/sync/library", { baseVersion: 0, data: { liked: [1] } }, token);
  assert.deepEqual([w1.status, w1.body.version], [200, 1]);
  // A second device that hasn't seen version 1 tries to write.
  const stale = await call("PUT", "/v1/sync/library", { baseVersion: 0, data: { liked: [2] } }, token);
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body.data, { liked: [1] });
  assert.equal((await call("PUT", "/v1/sync/library", { baseVersion: 1, data: { liked: [1, 2] } }, token)).body.version, 2);
  assert.deepEqual((await call("GET", "/v1/sync/library", null, token)).body.data, { liked: [1, 2] });
  assert.equal((await call("PUT", "/v1/sync/passwords", { baseVersion: 0, data: {} }, token)).status, 404);
  assert.equal((await call("GET", "/v1/sync/library")).status, 401);
});

test("deleting the account removes its data", async () => {
  const { call } = setup();
  const { token } = (await call("POST", "/v1/auth/signup", { email: "gone@b.co", password: "password1" })).body;
  await call("PUT", "/v1/sync/library", { baseVersion: 0, data: { a: 1 } }, token);
  assert.equal((await call("DELETE", "/v1/me", null, token)).status, 200);
  assert.equal((await call("GET", "/v1/sync/library", null, token)).status, 401);
  assert.equal((await call("POST", "/v1/auth/signin", { email: "gone@b.co", password: "password1" })).status, 401);
});

test("shared cache: anonymous, expires, honours the namespace's limit", async () => {
  const { call, tick } = setup();
  assert.equal((await call("PUT", "/v1/cache/search", { key: "ytsearch|daft punk", value: [{ id: "t1" }] })).body.stored, true);
  const hit = await call("GET", "/v1/cache/search?key=" + encodeURIComponent("ytsearch|daft punk"), null, null, "9.9.9.9");
  assert.deepEqual(hit.body.value, [{ id: "t1" }]);
  const many = await call("POST", "/v1/cache/search/lookup", { keys: ["ytsearch|daft punk", "missing"] });
  assert.deepEqual(Object.keys(many.body.found), ["ytsearch|daft punk"]);
  assert.equal((await call("PUT", "/v1/cache/passwords", { key: "x", value: 1 })).status, 404);
  assert.equal((await call("PUT", "/v1/cache/search", { key: "empty", value: [] })).body.stored, false);
  tick(3 * 24 * 3600_000 + 1);
  assert.equal((await call("GET", "/v1/cache/search?key=ytsearch%7Cdaft%20punk")).status, 404);
});

test("stream URLs bound to an IP are only served to that IP, and never past their expiry", async () => {
  const { call, tick } = setup();
  const url = "https://rr1---sn-x.googlevideo.com/videoplayback?expire=1&ip=203.0.113.7&id=o-abc";
  assert.equal(boundIp(url), "203.0.113.7");
  const put = await call("PUT", "/v1/cache/stream", { key: "https://youtube.com/watch?v=abc", value: { url }, expiresAt: 1_000_000 + 3600_000 });
  assert.equal(put.body.stored, true);
  assert.equal((await call("GET", "/v1/cache/stream?key=https%3A%2F%2Fyoutube.com%2Fwatch%3Fv%3Dabc", null, null, "198.51.100.1")).status, 404);
  assert.equal((await call("GET", "/v1/cache/stream?key=https%3A%2F%2Fyoutube.com%2Fwatch%3Fv%3Dabc", null, null, "203.0.113.7")).body.value.url, url);
  // Unbound (SoundCloud) links are shared with everyone.
  await call("PUT", "/v1/cache/stream", { key: "sc", value: { url: "https://cf-media.sndcdn.com/a.mp3?Policy=x" }, expiresAt: 1_000_000 + 600_000 });
  assert.equal((await call("GET", "/v1/cache/stream?key=sc", null, null, "198.51.100.1")).status, 200);
  tick(3600_000);
  assert.equal((await call("GET", "/v1/cache/stream?key=https%3A%2F%2Fyoutube.com%2Fwatch%3Fv%3Dabc", null, null, "203.0.113.7")).status, 404);
  assert.equal((await call("PUT", "/v1/cache/stream", { key: "bad", value: { url: "http://x" }, expiresAt: 2e6 })).status, 400);
});

test("admin: password, stats, disable and delete users, clear cache", async () => {
  const { call } = setup();
  const { token, user } = (await call("POST", "/v1/auth/signup", { email: "u@b.co", password: "password1" })).body;
  await call("PUT", "/v1/cache/lyrics", { key: "k", value: { text: "la" } });
  assert.equal((await call("GET", "/admin/api/stats")).status, 401);
  assert.equal((await call("POST", "/admin/api/login", { password: "wrong" })).status, 401);
  const admin = (await call("POST", "/admin/api/login", { password: "hunter22" })).body.token;
  const s = (await call("GET", "/admin/api/stats", null, admin)).body;
  assert.equal(s.users, 1);
  assert.deepEqual(s.cache.map((c) => c.ns), ["lyrics"]);
  assert.equal((await call("GET", "/admin/api/users?q=u@", null, admin)).body.users[0].email, "u@b.co");
  await call("POST", `/admin/api/users/${user.id}/disable`, { disabled: true }, admin);
  assert.equal((await call("GET", "/v1/me", null, token)).status, 401);
  assert.equal((await call("POST", "/v1/auth/signin", { email: "u@b.co", password: "password1" })).status, 403);
  assert.equal((await call("POST", "/admin/api/cache/clear", { ns: "lyrics" }, admin)).body.removed, 1);
  await call("DELETE", `/admin/api/users/${user.id}`, null, admin);
  assert.equal((await call("GET", "/admin/api/stats", null, admin)).body.users, 0);
  // Admin is off without a password.
  assert.equal((await setup({ adminPassword: "" }).call("POST", "/admin/api/login", { password: "" })).status, 403);
});

test("pages are served", async () => {
  const { app } = setup();
  for (const url of ["/", "/admin"]) {
    const r = await app.inject({ url });
    assert.equal(r.statusCode, 200);
    assert.match(r.headers["content-type"], /text\/html/);
  }
});
