// Instagram AI Robot dashboard. Plain ES modules, no inline scripts (strict CSP).
const $ = (sel, el = document) => el.querySelector(sel);
const state = { me: null, accounts: [], account: null, page: "overview" };

/** Tagged template that HTML-escapes every interpolated value. Use raw() to opt out. */
const raw = (s) => ({ raw: String(s) });
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const html = (strs, ...vals) => strs.reduce((o, s, i) => o + s + (i < vals.length ? (vals[i]?.raw !== undefined ? vals[i].raw : Array.isArray(vals[i]) ? vals[i].map((x) => x?.raw ?? esc(x)).join("") : esc(vals[i])) : ""), "");

async function api(path, opts = {}) {
  const res = await fetch("/api" + path, {
    method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  if (res.status === 401 && !path.startsWith("/auth")) { state.me = null; render(); throw new Error("Please sign in"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const fmt = (n) => Number(n ?? 0).toLocaleString();
const when = (d) => (d ? new Date(d).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "-");
const toast = (el, msg, ok = false) => { el.innerHTML = html`<div class="${ok ? "ok" : "err"}" role="status">${msg}</div>`; };

/* ---------- Auth ---------- */
async function loginView() {
  const { canRegister } = await api("/auth/status");
  let register = false;
  const draw = () => {
    $("#app").innerHTML = html`<div class="login card">
      <div class="brand"><span class="logo"></span><span>Instagram AI Robot</span></div>
      <h1>${register ? "Create admin account" : "Sign in"}</h1>
      <form id="f"><label for="email">Email</label><input id="email" type="email" required autocomplete="username">
      <label for="pw">Password</label><input id="pw" type="password" required minlength="${register ? 10 : 1}" autocomplete="${register ? "new-password" : "current-password"}">
      ${register ? raw('<p class="muted small">Minimum 10 characters.</p>') : ""}
      <div id="msg"></div><p><button class="btn" type="submit">${register ? "Create account" : "Sign in"}</button></p></form>
      ${canRegister ? raw(`<p class="small"><a href="#" id="toggle">${register ? "Back to sign in" : "First time? Create the admin account"}</a></p>`) : ""}</div>`;
    $("#toggle")?.addEventListener("click", (e) => { e.preventDefault(); register = !register; draw(); });
    $("#f").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api(register ? "/auth/register" : "/auth/login", { method: "POST", body: { email: $("#email").value, password: $("#pw").value } });
        await boot();
      } catch (err) { toast($("#msg"), err.message); }
    });
  };
  draw();
}

/* ---------- Shell ---------- */
const PAGES = [["overview", "Overview"], ["create", "Content Studio"], ["schedule", "Schedule"], ["inbox", "Inbox & Replies"], ["analytics", "Analytics"], ["hashtags", "Hashtag Research"], ["accounts", "Accounts"]];

function shell(body) {
  const a = state.account;
  $("#app").innerHTML = html`<div class="layout">
    <aside class="side"><div class="brand"><span class="logo"></span><span>AI Robot</span></div>
      <nav class="nav" aria-label="Main">${PAGES.map(([id, label]) => raw(`<button data-page="${id}" class="${state.page === id ? "active" : ""}">${esc(label)}</button>`))}</nav>
      <div class="spacer"></div><div class="small muted">${state.me.email}</div>
      <button class="btn sec sm" id="logout">Sign out</button></aside>
    <main class="main"><div class="top"><div><h1>${PAGES.find((p) => p[0] === state.page)[1]}</h1>
      <div class="muted small">AI: ${state.me.ai === "live" ? "live provider" : "demo generator"} &middot; official Meta Graph API only</div></div>
      <div class="row">${state.accounts.length ? raw(`<label class="small" for="acct">Account</label><select id="acct">${state.accounts.map((x) => `<option value="${esc(x.id)}" ${a?.id === x.id ? "selected" : ""}>@${esc(x.username)}${x.is_demo ? " (demo)" : ""}</option>`).join("")}</select>`) : ""}</div></div>
      <div id="page">${body}</div></main></div>`;
  document.querySelectorAll("[data-page]").forEach((b) => b.addEventListener("click", () => { state.page = b.dataset.page; render(); }));
  $("#logout").addEventListener("click", async () => { await api("/auth/logout", { method: "POST" }); state.me = null; render(); });
  $("#acct")?.addEventListener("change", (e) => { state.account = state.accounts.find((x) => x.id === e.target.value); render(); });
}

const noAccount = () => html`<div class="card empty"><p>Add an Instagram account first.</p><button class="btn" id="goacc">Go to Accounts</button></div>`;

/* ---------- Pages ---------- */
const pages = {
  async overview() {
    const a = state.account;
    const [rep, posts, inbox] = await Promise.all([api(`/accounts/${a.id}/analytics?days=30`), api(`/accounts/${a.id}/posts`), api(`/accounts/${a.id}/interactions`)]);
    const s = rep.stats;
    $("#page").innerHTML = html`${a.is_demo ? raw('<div class="banner">Demo account: data is simulated and nothing is sent to Instagram.</div>') : ""}
      <div class="grid g4">
        <div class="card stat"><div class="l">Followers</div><div class="v">${fmt(s.followers)}</div><div class="${s.followerChange >= 0 ? "up" : "down"} small">${s.followerChange >= 0 ? "+" : ""}${fmt(s.followerChange)} in 30d</div></div>
        <div class="card stat"><div class="l">Avg daily reach</div><div class="v">${fmt(s.avgReach)}</div></div>
        <div class="card stat"><div class="l">Scheduled</div><div class="v">${posts.filter((p) => p.status === "SCHEDULED").length}</div></div>
        <div class="card stat"><div class="l">AI replies sent</div><div class="v">${inbox.filter((i) => i.status === "REPLIED").length}</div></div></div>
      <div class="card"><h2>Followers, last 30 days</h2>${raw(lineChart(rep.series.map((r) => r.day.slice(5)), rep.series.map((r) => r.followers)))}</div>
      <div class="card"><h2>Growth summary</h2><pre>${rep.summary}</pre></div>`;
  },

  async create() {
    const a = state.account;
    $("#page").innerHTML = html`<div class="grid g2"><div class="card"><h2>Generate with AI</h2>
      <label for="kind">Format</label><select id="kind"><option value="POST">Feed post</option><option value="STORY">Story</option><option value="REEL">Reel</option></select>
      <label for="topic">Topic</label><input id="topic" maxlength="300" placeholder="e.g. spring coffee menu launch">
      <p><button class="btn" id="gen">Generate</button></p><div id="genmsg"></div></div>
      <div class="card"><h2>Draft</h2><form id="pf">
      <label for="caption">Caption</label><textarea id="caption" maxlength="2200"></textarea>
      <label for="tags">Hashtags (space separated, without #)</label><input id="tags">
      <div id="idea" class="muted small"></div>
      <label for="media">Public media URL (https, JPEG image or MP4 video)</label><input id="media" type="url" placeholder="https://...">
      <label for="when">Schedule for (leave empty to save as draft)</label><input id="when" type="datetime-local">
      <div id="pmsg"></div><p class="row"><button class="btn" type="submit">Save</button></p></form></div></div>`;
    $("#gen").addEventListener("click", async () => {
      $("#gen").disabled = true;
      try {
        const g = await api(`/accounts/${a.id}/generate`, { method: "POST", body: { kind: $("#kind").value, topic: $("#topic").value } });
        $("#caption").value = g.caption; $("#tags").value = g.hashtags.join(" ");
        $("#idea").textContent = "Media idea: " + g.media_idea + (g.script ? "  |  " + g.script.join("  |  ") : "");
        toast($("#genmsg"), g.source === "ai" ? "Generated with AI" : "Generated with the demo generator", true);
      } catch (e) { toast($("#genmsg"), e.message); }
      $("#gen").disabled = false;
    });
    $("#pf").addEventListener("submit", async (e) => {
      e.preventDefault();
      const w = $("#when").value;
      try {
        await api(`/accounts/${a.id}/posts`, { method: "POST", body: {
          kind: $("#kind").value, caption: $("#caption").value,
          hashtags: $("#tags").value.split(/[\s,#]+/).filter(Boolean),
          media_url: $("#media").value || null, scheduled_at: w ? new Date(w).toISOString() : null } });
        toast($("#pmsg"), w ? "Scheduled" : "Saved as draft", true);
      } catch (err) { toast($("#pmsg"), err.message); }
    });
  },

  async schedule() {
    const a = state.account;
    const posts = await api(`/accounts/${a.id}/posts`);
    $("#page").innerHTML = html`<div class="card">${posts.length ? raw(`<table><thead><tr><th>Type</th><th>Caption</th><th>When</th><th>Status</th><th></th></tr></thead><tbody>${posts.map((p) => html`<tr>
      <td><span class="badge">${p.kind}</span></td><td>${p.caption.slice(0, 90)}${p.error ? raw(`<div class="err small">${esc(p.error)}</div>`) : ""}</td>
      <td>${when(p.published_at || p.scheduled_at)}</td><td><span class="badge ${p.status}">${p.status}</span></td>
      <td class="row">${p.status !== "PUBLISHED" ? raw(`<button class="btn sm" data-pub="${esc(p.id)}">Publish now</button>`) : ""}<button class="btn sm sec" data-del="${esc(p.id)}">Delete</button></td></tr>`).join("")}</tbody></table>`) : raw('<div class="empty">No posts yet. Create one in Content Studio.</div>')}<div id="smsg"></div></div>`;
    document.querySelectorAll("[data-pub]").forEach((b) => b.addEventListener("click", async () => { b.disabled = true; try { await api(`/posts/${b.dataset.pub}/publish-now`, { method: "POST" }); } catch (e) { toast($("#smsg"), e.message); return; } render(); }));
    document.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => { if (confirm("Delete this post?")) { await api(`/posts/${b.dataset.del}`, { method: "DELETE" }); render(); } }));
  },

  async inbox() {
    const a = state.account;
    const items = await api(`/accounts/${a.id}/interactions`);
    $("#page").innerHTML = html`<div class="card"><h2>Automation</h2><div class="row">
      <label class="row"><input type="checkbox" id="adm" ${a.auto_dm ? "checked" : ""}> Auto-reply to DMs</label>
      <label class="row"><input type="checkbox" id="acm" ${a.auto_comment ? "checked" : ""}> Auto-reply to comments</label></div>
      <label for="voice">Brand voice (guides every AI reply and post)</label><input id="voice" maxlength="500" value="${a.brand_voice}">
      <p><button class="btn sm" id="save">Save</button></p><div id="imsg"></div></div>
      ${a.is_demo ? raw(`<div class="card"><h2>Try it (demo)</h2><div class="row"><select id="stype" aria-label="Type"><option value="DM">Incoming DM</option><option value="COMMENT">Incoming comment</option></select><input id="stext" aria-label="Message" value="Hi! Do you ship internationally?"><button class="btn sm" id="sim">Simulate</button></div></div>`) : ""}
      <div class="card"><h2>Conversations</h2>${items.length ? items.map((i) => html`<div class="chat"><div class="small muted"><span class="badge">${i.type}</span> @${i.sender_name || i.sender_id} &middot; ${when(i.created_at)} &middot; <span class="badge ${i.status}">${i.status}</span></div>
        <div class="bubble">${i.incoming}</div>${i.reply ? raw(`<div class="bubble me">${esc(i.reply)}</div>`) : ""}${i.error ? raw(`<div class="err small">${esc(i.error)}</div>`) : ""}</div><hr>`) : raw('<div class="empty">No messages yet. Enable auto-reply and configure the Meta webhook (see README).</div>')}</div>`;
    $("#save").addEventListener("click", async () => {
      try {
        const u = await api(`/accounts/${a.id}`, { method: "PATCH", body: { auto_dm: $("#adm").checked, auto_comment: $("#acm").checked, brand_voice: $("#voice").value } });
        Object.assign(a, u); toast($("#imsg"), "Saved", true);
      } catch (e) { toast($("#imsg"), e.message); }
    });
    $("#sim")?.addEventListener("click", async () => { try { await api(`/accounts/${a.id}/simulate`, { method: "POST", body: { type: $("#stype").value, text: $("#stext").value } }); render(); } catch (e) { toast($("#imsg"), e.message); } });
  },

  async analytics() {
    const a = state.account;
    let days = 30;
    const draw = async () => {
      const r = await api(`/accounts/${a.id}/analytics?days=${days}`);
      const s = r.stats;
      $("#page").innerHTML = html`<div class="row"><label for="days">Range</label><select id="days">${[7, 30, 90].map((d) => raw(`<option value="${d}" ${d === days ? "selected" : ""}>${d} days</option>`))}</select></div><br>
        <div class="grid g4"><div class="card stat"><div class="l">Follower growth</div><div class="v">${s.followerGrowthPct}%</div></div>
        <div class="card stat"><div class="l">Avg reach</div><div class="v">${fmt(s.avgReach)}</div></div>
        <div class="card stat"><div class="l">Avg impressions</div><div class="v">${fmt(s.avgImpressions)}</div></div>
        <div class="card stat"><div class="l">Avg profile views</div><div class="v">${fmt(s.avgProfileViews)}</div></div></div>
        <div class="grid g2"><div class="card"><h2>Followers</h2>${raw(lineChart(r.series.map((x) => x.day.slice(5)), r.series.map((x) => x.followers)))}</div>
        <div class="card"><h2>Reach</h2>${raw(lineChart(r.series.map((x) => x.day.slice(5)), r.series.map((x) => x.reach)))}</div></div>
        <div class="card"><h2>Growth report</h2><pre>${r.summary}</pre></div>
        <div class="card"><h2>Top recent posts</h2>${r.topMedia.length ? raw(`<table><tbody>${r.topMedia.map((m) => html`<tr><td>${m.caption.slice(0, 80)}</td><td>${m.like_count} likes</td><td>${m.comments_count} comments</td></tr>`).join("")}</tbody></table>`) : raw('<div class="empty">No media data.</div>')}</div>`;
      $("#days").addEventListener("change", (e) => { days = Number(e.target.value); draw(); });
    };
    await draw();
  },

  async hashtags() {
    const a = state.account;
    $("#page").innerHTML = html`<div class="card"><label for="q">Topic or seed hashtag</label><div class="row"><input id="q" placeholder="e.g. specialty coffee"><button class="btn" id="go">Research</button></div>
      <p class="muted small">Uses the Graph API hashtag search (Meta limits this to 30 unique hashtags per account per 7 days, so only the top 5 ideas are looked up).</p><div id="hmsg"></div></div><div id="hres"></div>`;
    $("#go").addEventListener("click", async () => {
      $("#go").disabled = true;
      try {
        const r = await api(`/accounts/${a.id}/hashtags`, { method: "POST", body: { query: $("#q").value } });
        $("#hres").innerHTML = html`<div class="card"><table><thead><tr><th>Hashtag</th><th>Why</th><th>Avg top-post engagement</th></tr></thead><tbody>${r.map((h) => html`<tr><td>#${h.tag}</td><td>${h.reason}${h.note ? raw(`<div class="err small">${esc(h.note)}</div>`) : ""}</td><td>${h.avg_engagement ?? "-"}</td></tr>`)}</tbody></table></div>`;
        $("#hmsg").innerHTML = "";
      } catch (e) { toast($("#hmsg"), e.message); }
      $("#go").disabled = false;
    });
  },

  async accounts() {
    $("#page").innerHTML = html`<div class="card"><h2>Connected accounts</h2>${state.accounts.length ? raw(`<table><tbody>${state.accounts.map((x) => html`<tr><td>@${x.username} ${x.is_demo ? raw('<span class="badge demo">demo</span>') : ""}</td><td>${fmt(x.followers)} followers</td><td>${x.has_token ? "Token stored (encrypted)" : "No token"}</td><td><button class="btn sm danger" data-rm="${x.id}">Remove</button></td></tr>`).join("")}</tbody></table>`) : raw('<div class="empty">No accounts yet.</div>')}</div>
      <div class="grid g2"><div class="card"><h2>Connect Instagram Business account</h2>
      <p class="muted small">Use an Instagram Business/Creator account linked to a Facebook Page, and a long-lived access token from your Meta app with instagram_basic, instagram_content_publish, instagram_manage_comments, instagram_manage_messages and instagram_manage_insights. The token is encrypted (AES-256-GCM) and never shown again.</p>
      <form id="cf"><label for="igid">Instagram Business account ID</label><input id="igid" inputmode="numeric" required>
      <label for="tok">Access token</label><input id="tok" type="password" autocomplete="off" required><div id="cmsg"></div><p><button class="btn" type="submit">Connect</button></p></form></div>
      <div class="card"><h2>Demo account</h2><p class="muted small">Explore everything with simulated data. No credentials needed; nothing is sent to Instagram.</p>
      <label for="dn">Username</label><input id="dn" value="demo_brand" maxlength="30"><p><button class="btn sec" id="demo">Create demo account</button></p><div id="dmsg"></div></div></div>`;
    $("#cf").addEventListener("submit", async (e) => {
      e.preventDefault();
      try { await api("/accounts", { method: "POST", body: { ig_user_id: $("#igid").value.trim(), access_token: $("#tok").value.trim() } }); state.page = "overview"; await boot(); } catch (err) { toast($("#cmsg"), err.message); }
    });
    $("#demo").addEventListener("click", async () => { try { await api("/accounts/demo", { method: "POST", body: { username: $("#dn").value } }); state.page = "overview"; await boot(); } catch (e) { toast($("#dmsg"), e.message); } });
    document.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", async () => { if (confirm("Remove this account and all its data?")) { await api(`/accounts/${b.dataset.rm}`, { method: "DELETE" }); state.account = null; await boot(); } }));
  },
};

function lineChart(labels, values) {
  if (!values.length) return '<div class="empty">No data yet.</div>';
  const W = 560, H = 180, P = 32;
  const min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  const x = (i) => P + (i * (W - P * 2)) / Math.max(values.length - 1, 1);
  const y = (v) => H - P - ((v - min) / span) * (H - P * 2);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const step = Math.ceil(labels.length / 6);
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Line chart"><polyline fill="none" stroke="#7c3aed" stroke-width="2.5" points="${pts}"/>
    <text x="2" y="${P}">${fmt(max)}</text><text x="2" y="${H - P}">${fmt(min)}</text>
    ${labels.map((l, i) => (i % step === 0 ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(l)}</text>` : "")).join("")}</svg>`;
}

/* ---------- Boot / render ---------- */
async function render() {
  if (!state.me) return loginView();
  if (state.page !== "accounts" && !state.account) { shell(noAccount()); $("#goacc")?.addEventListener("click", () => { state.page = "accounts"; render(); }); return; }
  shell('<div class="muted">Loading...</div>');
  try { await pages[state.page](); } catch (e) { $("#page").innerHTML = html`<div class="card err">${e.message}</div>`; }
}

async function boot() {
  try {
    state.me = await api("/me");
    state.accounts = await api("/accounts");
    state.account = state.accounts.find((a) => a.id === state.account?.id) || state.accounts[0] || null;
    if (!state.account) state.page = "accounts";
    else if (state.page === "accounts" && !state.boot) state.page = "overview";
    state.boot = true;
  } catch { state.me = null; }
  render();
}
boot();
