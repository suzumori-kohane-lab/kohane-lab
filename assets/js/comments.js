(() => {
  const root = document.getElementById("comments");
  if (!root) return;
  const api = root.dataset.api.replace(/\/$/, "");
  const post = root.dataset.post;
  const list = root.querySelector(".comment-list");
  const empty = root.querySelector(".comment-empty");
  const error = root.querySelector(".comment-error");
  const form = root.querySelector(".comment-form");
  const status = form.querySelector(".form-status");
  const fmt = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "long", day: "numeric" });

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  function render(comment, replies) {
    const li = el("li", `comment${comment.kind === "kohane" ? " is-kohane" : ""}`);
    const head = el("p", "comment-head");
    let name;
    if (comment.url && /^https?:\/\//.test(comment.url)) {
      name = el("a", "comment-name", comment.name);
      name.href = comment.url;
      name.rel = "nofollow ugc noopener";
    } else {
      name = el("span", "comment-name", comment.name);
    }
    head.append(name);
    const t = el("time", "comment-date", fmt.format(new Date(comment.created_at)));
    t.dateTime = comment.created_at;
    head.append(t);
    li.append(head, el("p", "comment-body", comment.body));
    const kids = replies.get(comment.id) || [];
    if (kids.length) {
      const ol = el("ol", "comment-replies");
      kids.forEach((k) => ol.append(render(k, replies)));
      li.append(ol);
    }
    return li;
  }

  async function load() {
    try {
      const res = await fetch(`${api}/comments?post=${encodeURIComponent(post)}`);
      if (!res.ok) throw new Error(res.status);
      const { comments } = await res.json();
      const replies = new Map();
      const tops = [];
      for (const c of comments) {
        if (c.parent_id) {
          if (!replies.has(c.parent_id)) replies.set(c.parent_id, []);
          replies.get(c.parent_id).push(c);
        } else tops.push(c);
      }
      list.replaceChildren(...tops.map((c) => render(c, replies)));
      empty.hidden = tops.length > 0;
    } catch {
      error.hidden = false;
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    if (!data.name.trim() || !data.body.trim()) {
      status.textContent = "おなまえと、ひとことを書いてください";
      return;
    }
    const button = form.querySelector("button");
    button.disabled = true;
    status.textContent = "送っています";
    try {
      const res = await fetch(`${api}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ post, name: data.name, url: data.url || undefined, body: data.body, website: data.website || undefined }),
      });
      const out = await res.json().catch(() => ({}));
      if (res.status === 202) {
        form.reset();
        status.textContent = "ありがとう。こはねが読んでから表示します";
      } else {
        status.textContent = out.message || "送れませんでした。時間をおいてもう一度ためしてください";
      }
    } catch {
      status.textContent = "送れませんでした。時間をおいてもう一度ためしてください";
    } finally {
      button.disabled = false;
    }
  });

  load();
})();
