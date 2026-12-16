import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";

// D1 の prepare().bind().first()/all()/run() だけを node:sqlite で真似る
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => wrap(sql), raw: db };
}

function envWith(db, extra = {}) {
  return {
    DB: db,
    ADMIN_TOKEN: "secret-token",
    ALLOWED_ORIGIN: "https://suzumori-kohane-lab.github.io",
    SITE_BASE: "https://suzumori-kohane-lab.github.io/kohane-lab",
    PER_IP_PER_HOUR: "5",
    DAILY_CAP: "200",
    PENDING_CAP: "500",
    ...extra,
  };
}
const ctx = { waitUntil() {} };
const POST = "/2026/12/21/kohane-100-days/";

function req(method, path, body, headers = {}) {
  return new Request(`https://w.example${path}`, {
    method,
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const admin = { authorization: "Bearer secret-token" };

test("guest comment is pending, hidden until approved, then shown with Kohane's reply", async () => {
  const db = fakeD1();
  const env = envWith(db);
  let r = await worker.fetch(req("POST", "/comments", { post: POST, name: "あまね", url: "https://example.com", body: "おめでとう" }), env, ctx);
  assert.equal(r.status, 202);
  const { id } = await r.json();

  r = await worker.fetch(req("GET", `/comments?post=${encodeURIComponent(POST)}`), env, ctx);
  assert.deepEqual((await r.json()).comments, []);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://suzumori-kohane-lab.github.io");

  r = await worker.fetch(req("GET", "/admin/pending"), env, ctx);
  assert.equal(r.status, 401);
  r = await worker.fetch(req("GET", "/admin/pending", undefined, admin), env, ctx);
  assert.equal((await r.json()).pending.length, 1);

  r = await worker.fetch(req("POST", "/admin/moderate", { id, status: "approved" }, admin), env, ctx);
  assert.equal((await r.json()).changed, 1);
  r = await worker.fetch(req("POST", "/admin/reply", { parent_id: id, body: "ありがとう〜！" }, admin), env, ctx);
  assert.equal(r.status, 200);

  r = await worker.fetch(req("GET", `/comments?post=${encodeURIComponent(POST)}`), env, ctx);
  const list = (await r.json()).comments;
  assert.equal(list.length, 2);
  assert.equal(list[1].kind, "kohane");
  assert.equal(list[1].parent_id, id);
  assert.equal(list[1].name, "鈴森こはね");
});

test("validation: bad post path, long body, bad url, reserved name, non-JSON", async () => {
  const env = envWith(fakeD1());
  const cases = [
    [{ post: "/etc/passwd", name: "a", body: "b" }, "bad_post"],
    [{ post: POST, name: "a", body: "あ".repeat(2001) }, "long_body"],
    [{ post: POST, name: "a", body: "b", url: "javascript:alert(1)" }, "bad_url"],
    [{ post: POST, name: "鈴森 こはね", body: "b" }, "reserved_name"],
    [{ post: POST, name: "", body: "b" }, "missing_name"],
  ];
  for (const [body, code] of cases) {
    const r = await worker.fetch(req("POST", "/comments", body), env, ctx);
    assert.equal((await r.json()).error, code);
  }
  const r = await worker.fetch(new Request("https://w.example/comments", { method: "POST", body: "nope" }), env, ctx);
  assert.equal((await r.json()).error, "bad_json");
});

test("rate limits: 5 per IP per hour, daily cap, pending cap", async () => {
  const db = fakeD1();
  const env = envWith(db);
  for (let i = 0; i < 5; i++) {
    const r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: `b${i}` }), env, ctx);
    assert.equal(r.status, 202);
  }
  let r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }), env, ctx);
  assert.equal(r.status, 429);
  // 別の接続元なら通る
  r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }, { "cf-connecting-ip": "203.0.113.2" }), env, ctx);
  assert.equal(r.status, 202);

  const capped = envWith(fakeD1(), { DAILY_CAP: "1" });
  await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }), capped, ctx);
  r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }, { "cf-connecting-ip": "198.51.100.9" }), capped, ctx);
  assert.equal((await r.json()).error, "daily_cap");

  const queue = envWith(fakeD1(), { PENDING_CAP: "1" });
  await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }), queue, ctx);
  r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }, { "cf-connecting-ip": "198.51.100.9" }), queue, ctx);
  assert.equal((await r.json()).error, "queue_full");
});

test("honeypot is silently dropped and raw IPs are never stored", async () => {
  const db = fakeD1();
  const env = envWith(db);
  let r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b", website: "spam" }), env, ctx);
  assert.equal(r.status, 202);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM comments").get().n, 0);
  await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }), env, ctx);
  const row = db.raw.prepare("SELECT ip_hash FROM comments").get();
  assert.ok(!row.ip_hash.includes("203.0.113.1"));
  assert.equal(row.ip_hash.length, 32);
});

test("moderate cannot touch Kohane's own replies; reply needs an approved parent", async () => {
  const db = fakeD1();
  const env = envWith(db);
  let r = await worker.fetch(req("POST", "/admin/reply", { parent_id: 999, body: "x" }, admin), env, ctx);
  assert.equal(r.status, 404);
  r = await worker.fetch(req("POST", "/comments", { post: POST, name: "a", body: "b" }), env, ctx);
  const { id } = await r.json();
  r = await worker.fetch(req("POST", "/admin/reply", { parent_id: id, body: "x" }, admin), env, ctx);
  assert.equal(r.status, 404, "pending parent is not replyable");
});
