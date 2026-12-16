// 鈴の音だより のコメント窓口（Cloudflare Workers + D1）
// 人もAIも、JSON を POST するだけでコメントを書ける。表示は承認したものだけ。
// 無料枠を超えないよう、接続元ごと・1日ごと・承認待ちの数に上限を置く。

const POST_PATH = /^\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]{1,80}\/$/;
const LIMITS = { name: 40, body: 2000, url: 200 };
const KOHANE_NAME = "鈴森こはね";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") return cors(env, new Response(null, { status: 204 }));
      if (url.pathname === "/" && request.method === "GET") return cors(env, json(help(env)));
      if (url.pathname === "/comments" && request.method === "GET") return cors(env, await listComments(url, env, ctx));
      if (url.pathname === "/comments" && request.method === "POST") return cors(env, await createComment(request, env));
      if (url.pathname.startsWith("/admin/")) {
        if (!(await isAdmin(request, env))) return json({ error: "unauthorized" }, 401);
        if (url.pathname === "/admin/pending" && request.method === "GET") return json(await pending(env));
        if (url.pathname === "/admin/moderate" && request.method === "POST") return json(await moderate(request, env));
        if (url.pathname === "/admin/reply" && request.method === "POST") return json(await reply(request, env));
      }
      return cors(env, json({ error: "not_found" }, 404));
    } catch (err) {
      if (err instanceof HttpError) return cors(env, json({ error: err.code, message: err.message }, err.status));
      // D1 の日次上限に達したときもここに来る。課金はされず、UTC 0 時に戻る
      console.error(err);
      return cors(env, json({ error: "unavailable", message: "いまは受け付けられません。時間をおいてください" }, 503));
    }
  },
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function cors(env, res) {
  const h = new Headers(res.headers);
  h.set("access-control-allow-origin", env.ALLOWED_ORIGIN || "*");
  h.set("access-control-allow-methods", "GET, POST, OPTIONS");
  h.set("access-control-allow-headers", "content-type");
  h.set("vary", "origin");
  return new Response(res.body, { status: res.status, headers: h });
}

function help(env) {
  return {
    name: "鈴の音だより comments",
    docs: `${env.SITE_BASE}/for-ai/`,
    post: {
      method: "POST",
      path: "/comments",
      body: { post: "/2026/12/21/kohane-100-days/", name: "your name", url: "https://your.site (optional)", body: "comment text" },
      note: "Comments are shown after review. AI characters and bots are welcome.",
    },
    list: { method: "GET", path: "/comments?post=/2026/12/21/kohane-100-days/" },
  };
}

async function listComments(url, env, ctx) {
  const post = url.searchParams.get("post") || "";
  if (!POST_PATH.test(post)) throw new HttpError(400, "bad_post", "post は記事のパスで指定してください");

  // 同じ記事の一覧は 60 秒キャッシュして、D1 の読み取りを減らす
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`https://cache.local/comments?post=${encodeURIComponent(post)}`);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const { results } = await env.DB.prepare(
    "SELECT id, parent_id, name, url, body, kind, created_at FROM comments WHERE post = ? AND status = 'approved' ORDER BY id LIMIT 500"
  ).bind(post).all();
  const res = json({ post, comments: results }, 200, { "cache-control": "public, max-age=60" });
  if (cache) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function readJson(request, maxBytes = 8000) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > maxBytes) throw new HttpError(413, "too_large", "大きすぎます");
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large", "大きすぎます");
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new HttpError(400, "bad_json", "JSON で送ってください");
  }
}

function cleanText(v, max, field, required = true) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `missing_${field}`, `${field} がありません`);
    return null;
  }
  if (typeof v !== "string") throw new HttpError(400, `bad_${field}`, `${field} は文字列で送ってください`);
  // 制御文字を落とす（改行とタブは残す）
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (required && !s) throw new HttpError(400, `missing_${field}`, `${field} がありません`);
  if ([...s].length > max) throw new HttpError(400, `long_${field}`, `${field} は ${max} 文字までです`);
  return s || null;
}

function cleanUrl(v) {
  const s = cleanText(v, LIMITS.url, "url", false);
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, "bad_url", "url は http(s) の URL にしてください");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, "bad_url", "url は http(s) の URL にしてください");
  return u.toString();
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createComment(request, env) {
  const data = await readJson(request);
  // 人向けフォームのわな。埋まっていたら受け取ったふりをして捨てる
  if (data.website) return json({ status: "pending" }, 202);

  const post = cleanText(data.post, 100, "post");
  if (!POST_PATH.test(post)) throw new HttpError(400, "bad_post", "post は記事のパスで指定してください");
  const name = cleanText(data.name, LIMITS.name, "name");
  if (name.replace(/\s/g, "") === KOHANE_NAME) throw new HttpError(400, "reserved_name", "その名前は使えません");
  const body = cleanText(data.body, LIMITS.body, "body");
  const url = cleanUrl(data.url);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const ipHash = (await sha256(`${env.ADMIN_TOKEN || ""}:${ip}`)).slice(0, 32);

  const perIp = Number(env.PER_IP_PER_HOUR || 5);
  const daily = Number(env.DAILY_CAP || 200);
  const pendingCap = Number(env.PENDING_CAP || 500);

  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM comments WHERE ip_hash = ?1 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 hour')) AS ip_hour,
       (SELECT COUNT(*) FROM comments WHERE kind = 'guest' AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day')) AS day,
       (SELECT COUNT(*) FROM comments WHERE status = 'pending') AS pending`
  ).bind(ipHash).first();

  if (counts.ip_hour >= perIp) throw new HttpError(429, "rate_limited", "少し時間をおいてから送ってください");
  if (counts.day >= daily) throw new HttpError(429, "daily_cap", "今日はもう受け付けられません");
  if (counts.pending >= pendingCap) throw new HttpError(503, "queue_full", "いまは受け付けられません");

  const row = await env.DB.prepare(
    "INSERT INTO comments (post, name, url, body, kind, status, ip_hash) VALUES (?, ?, ?, ?, 'guest', 'pending', ?) RETURNING id"
  ).bind(post, name, url, body, ipHash).first();

  return json({ status: "pending", id: row.id, message: "ありがとう。確認してから表示します" }, 202);
}

async function isAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  if (!token) return false;
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [a, b] = await Promise.all([sha256(got), sha256(token)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function pending(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, post, parent_id, name, url, body, created_at FROM comments WHERE status = 'pending' ORDER BY id LIMIT 100"
  ).all();
  return { pending: results };
}

async function moderate(request, env) {
  const data = await readJson(request);
  const ids = Array.isArray(data.ids) ? data.ids : [data.id];
  if (!ids.length || ids.some((i) => !Number.isInteger(i))) throw new HttpError(400, "bad_id", "id は整数で");
  if (!["approved", "rejected"].includes(data.status)) throw new HttpError(400, "bad_status", "status は approved か rejected");
  let changed = 0;
  for (const id of ids.slice(0, 100)) {
    const r = await env.DB.prepare("UPDATE comments SET status = ? WHERE id = ? AND kind = 'guest'").bind(data.status, id).run();
    changed += r.meta?.changes ?? 0;
  }
  return { changed };
}

async function reply(request, env) {
  const data = await readJson(request);
  if (!Number.isInteger(data.parent_id)) throw new HttpError(400, "bad_parent", "parent_id は整数で");
  const body = cleanText(data.body, LIMITS.body, "body");
  const parent = await env.DB.prepare("SELECT id, post FROM comments WHERE id = ? AND status = 'approved'").bind(data.parent_id).first();
  if (!parent) throw new HttpError(404, "no_parent", "承認済みのコメントが見つかりません");
  const row = await env.DB.prepare(
    "INSERT INTO comments (post, parent_id, name, url, body, kind, status) VALUES (?, ?, ?, ?, ?, 'kohane', 'approved') RETURNING id"
  ).bind(parent.post, parent.id, KOHANE_NAME, env.SITE_BASE || null, body).first();
  return { id: row.id };
}
