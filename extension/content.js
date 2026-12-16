// X Post Stats in Timeline
// ページ本体(MAIN world)で動作し、一覧の各ポストの下に統計行を表示します。
//  - インプレッション: Xが今もAPIレスポンスに含めている views.count を利用(全ポスト)
//  - エンゲージメント/プロフィールアクセス/詳細クリック: 自分のポストのみ
//      (1) アナリティクス画面を開いたときのAPIレスポンス/画面表示を読み取って保存
//      (2) 一度アナリティクスを開くと、そのリクエストを雛形にして他の自分のポスト分を低速で自動取得
// 参考: SamuelZ12/x-view-counts-back (MIT)
(function () {
  "use strict";
  if (window.__xps) return;

  // ===== 設定 =====
  const CFG = {
    autoFetch: true,        // false にすると自動取得せず、手動で開いた分だけ保存
    minDelayMs: 2000,       // 自動取得の最小間隔
    jitterMs: 1500,         // 上乗せランダム間隔
    maxPerHour: 100,        // 1時間あたりの自動取得上限
    ttlMs: 60 * 60 * 1000,  // この時間を過ぎたら再取得
    retryMs: 10 * 60 * 1000,// 失敗/未取得ポストの再試行間隔
    pauseMs: 15 * 60 * 1000,// エラー時の一時停止
    maxStore: 3000,
  };
  const VERSION = "1.0.4";
  let lastError = null;
  const counters = { views: 0, bookmarks: 0 };
  const opLog = new Map(); // 直近のAPI操作名 -> {n, views, bookmarks, size, t}
  const STORE_KEY = "xps:v2";
  try { localStorage.removeItem("xps:v1"); localStorage.removeItem("xps:keys:v1"); } catch (_) {}
  const MARK = "data-xps";

  // ===== 保存(localStorage) =====
  const store = new Map(); // id -> {impressions, engagements, profile, detail, t}
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    for (const k in raw) store.set(k, raw[k]);
  } catch (_) {}
  let persistTimer = null;
  const persist = () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      try {
        if (store.size > CFG.maxStore) {
          const old = [...store.entries()].sort((a, b) => (a[1].t || 0) - (b[1].t || 0));
          for (let i = 0; i < store.size - CFG.maxStore; i++) store.delete(old[i][0]);
        }
        localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(store)));
      } catch (_) {}
    }, 500);
  };
  const saveStats = (id, m) => {
    if (!id || !/^\d{5,}$/.test(String(id))) return;
    const keys = Object.keys(m);
    if (!keys.length) return;
    store.set(String(id), Object.assign({}, store.get(String(id)), m, { t: Date.now() }));
    persist();
  };

  // ===== タイムラインのviews.count(インプレッション) =====
  const views = new Map(), bookmarks = new Map();
  const harvestViews = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 60) return;
    if (Array.isArray(node)) { for (const x of node) harvestViews(x, depth + 1); return; }
    const id = node.rest_id || node.id_str;
    const v = node.views || node.ext_views;
    if (id && v && v.count !== undefined) {
      const n = Number(v.count);
      if (Number.isInteger(n) && n >= 0) {
        counters.views++;
        views.delete(String(id));
        views.set(String(id), n);
        if (views.size > 5000) views.delete(views.keys().next().value);
      }
    }
    const bk = node.legacy && typeof node.legacy === "object" ? node.legacy.bookmark_count : node.bookmark_count;
    if (id && bk !== undefined) {
      const b = Number(bk);
      if (Number.isInteger(b) && b >= 0) {
        counters.bookmarks++;
        bookmarks.delete(String(id)); bookmarks.set(String(id), b);
        if (bookmarks.size > 5000) bookmarks.delete(bookmarks.keys().next().value);
      }
    }
    for (const k in node) { const x = node[k]; if (x && typeof x === "object") harvestViews(x, depth + 1); }
  };

  // ===== アナリティクス系レスポンスの読み取り =====
  const KEYMAP = {
    impressions: ["impressions", "impression_count", "impressioncount"],
    engagements: ["engagements", "engagement_count", "engagementcount", "total_engagements"],
    profile: ["user_profile_clicks", "userprofileclicks", "profile_clicks", "profileclicks"],
    detail: ["detail_expands", "detailexpands"],
  };
  const REV = {};
  for (const m in KEYMAP) for (const k of KEYMAP[m]) REV[k] = m;
  const KEYS_KEY = "xps:keys:v2";
  const learned = new Set();
  try { const st = JSON.parse(localStorage.getItem(KEYS_KEY) || "{}"); Object.assign(REV, st); for (const k in st) learned.add(k); } catch (_) {}
  const ANALYTICS_RE = /user_profile_clicks|userProfileClicks|profile_clicks|detail_expands|detailExpands/;

  const toNum = (v) => {
    if (v && typeof v === "object") v = v.count !== undefined ? v.count : v.value !== undefined ? v.value : v.total;
    if (typeof v === "string" && /^\d+$/.test(v)) v = Number(v);
    return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
  };
  const dialogEl = () => document.querySelector('[role="dialog"], [aria-modal="true"]');
  let lastClick = null; // 直近でクリックしたポスト {id,t}
  const pendingId = () => (lastClick && Date.now() - lastClick.t < 15000 ? lastClick.id : null);
  const pageAnalyticsId = () => {
    const m = location.pathname.match(/\/status\/(\d+)\/analytics/);
    if (m) return m[1];
    const d = dialogEl();
    if (d && /アナリティクス|analytics/i.test(d.textContent || "")) {
      for (const a of d.querySelectorAll('a[href*="/status/"]')) {
        const mm = (a.getAttribute("href") || "").match(/\/status\/(\d+)/);
        if (mm) return mm[1];
      }
      if (lastClick && Date.now() - lastClick.t < 10 * 60e3) return lastClick.id;
    }
    return null;
  };
  document.addEventListener("click", (e) => {
    try {
      const t = e.target;
      const a = t && t.closest && t.closest('a[href*="/analytics"]');
      const am = a && (a.getAttribute("href") || "").match(/\/status\/(\d+)\/analytics/);
      if (am) { lastClick = { id: am[1], t: Date.now() }; return; }
      const art = t && t.closest && t.closest("article");
      const id = art && permalinkId(art);
      if (id) lastClick = { id, t: Date.now() };
    } catch (_) {}
  }, true);
  const harvestAnalytics = (node, depth, fallbackId) => {
    if (!node || typeof node !== "object" || depth > 60) return;
    if (Array.isArray(node)) { for (const x of node) harvestAnalytics(x, depth + 1, fallbackId); return; }
    const m = {};
    for (const k in node) {
      const metric = REV[k.toLowerCase()];
      if (metric) { const n = toNum(node[k]); if (n !== undefined) m[metric] = n; }
    }
    // {name:"user_profile_clicks", value: 12} 形式
    const nm = node.metric_name || node.metricName || node.metric || node.name || node.type;
    if (typeof nm === "string" && REV[nm.toLowerCase()]) {
      const n = toNum(node.value !== undefined ? node.value : node.count !== undefined ? node.count : node.total);
      if (n !== undefined) m[REV[nm.toLowerCase()]] = n;
    }
    const own = node.rest_id || node.id_str || node.tweet_id || node.tweetId || (/^\d{5,}$/.test(String(node.id)) ? node.id : null);
    const cur = own || fallbackId; // 数字のまとまりにIDが無い場合は、親のIDを引き継ぐ
    if (Object.keys(m).length) saveStats(cur, m);
    for (const k in node) { const x = node[k]; if (x && typeof x === "object") harvestAnalytics(x, depth + 1, cur); }
  };

  // ===== アナリティクス画面の表示を読み取る(APIの形式が変わっても動くための保険) =====
  const LABELS = [
    ["impressions", /^(インプレッション数?|impressions?)$/i],
    ["engagements", /^(エンゲージメント数?|engagements?)$/i],
    ["detail", /^(詳細のクリック数|詳細の?展開数|detail expands?)$/i],
    ["profile", /^(プロフィールへのアクセス数|プロフィールのアクセス数|profile visits?)$/i],
  ];
  const scrapeDialog = () => {
    const id = pageAnalyticsId();
    if (!id) return;
    const root = dialogEl() || document.body;
    const out = {};
    for (const el of root.querySelectorAll("span, div, p")) {
      if (el.children.length) continue;
      const label = (el.textContent || "").trim();
      if (!label || label.length > 20) continue;
      const hit = LABELS.find(([, re]) => re.test(label));
      if (!hit || out[hit[0]] !== undefined) continue;
      let p = el;
      for (let i = 0; i < 4 && p.parentElement; i++) {
        p = p.parentElement;
        const after = (p.textContent || "").split(label)[1] || "";
        const m = after.match(/\d[\d,]*/);
        if (m) { out[hit[0]] = Number(m[0].replace(/,/g, "")); break; }
      }
    }
    if (Object.keys(out).length) { saveStats(id, out); learnFromScrape(id, out); }
  };

  // 画面に出ている数字と一致する値を、直近のAPIレスポンスから探してキー名と雛形を学習する
  const recent = [];
  const learnedFor = new Set(), tries = new Map();
  const BAD_KEY = /(reply|retweet|quote|favorite|like|bookmark|follower|following|friends|statuses|listed|media|view)_?(count|counts)?$|^count$|^id$/i;
  const findMetricKeys = (node, out, need, depth) => {
    if (!node || typeof node !== "object" || depth > 60) return null;
    if (!Array.isArray(node)) {
      const hits = {}, used = new Set();
      for (const k in node) {
        if (BAD_KEY.test(k)) continue;
        const v = toNum(node[k]);
        if (v === undefined) continue;
        for (const m in out) if (!used.has(m) && out[m] === v) { hits[k.toLowerCase()] = m; used.add(m); break; }
      }
      if (used.size >= need) return hits;
    }
    for (const k in node) { const r = findMetricKeys(node[k], out, need, depth + 1); if (r) return r; }
    return null;
  };
  const learnFromScrape = (id, out) => {
    if (learnedFor.has(id)) return;
    const need = Math.min(4, Object.keys(out).length);
    if (need < 3) return;
    const n = (tries.get(id) || 0) + 1; tries.set(id, n);
    if (n > 20) return;
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      if (r.text.length > 50000 || !(r.text.includes(id) || (r.req.url || "").includes(id))) continue;
      let j; try { j = JSON.parse(r.text); } catch (_) { continue; }
      const found = findMetricKeys(j, out, need, 0);
      if (!found) continue;
      Object.assign(REV, found);
      for (const k in found) learned.add(k);
      try { localStorage.setItem(KEYS_KEY, JSON.stringify(Object.assign(JSON.parse(localStorage.getItem(KEYS_KEY) || "{}"), found))); } catch (_) {}
      learn(recent[i].req, id);
      harvestAnalytics(j, 0, id);
      learnedFor.add(id);
      return;
    }
  };

  // ===== 通信の監視(fetch / XHR) =====
  const isApi = (raw) => {
    try {
      const u = new URL(raw, location.href);
      const sub = /^[\w-]+\.(x|twitter)\.com$/.test(u.hostname);
      return sub || (/^(x|twitter)\.com$/.test(u.hostname) && (u.pathname.startsWith("/i/api/") || u.pathname.startsWith("/graphql/")));
    } catch (_) { return false; }
  };
  const netLog = [];
  const logNet = (m, url, status, ct, len) => {
    try {
      const u = new URL(url, location.href);
      netLog.push([m, u.hostname, u.pathname.split("/").slice(-2).join("/"), status, String(ct || "").split(";")[0], len]);
      if (netLog.length > 120) netLog.shift();
    } catch (_) {}
  };
  const outline = (root) => {
    const out = [];
    const walk = (el, d) => {
      if (out.length >= 80 || d > 9) return;
      const tag = el.tagName.toLowerCase();
      if (tag === "svg" || tag === "img" || tag === "path") { out.push("  ".repeat(d) + tag); return; }
      const attrs = ["role", "data-testid"].map((k) => (el.getAttribute(k) ? k.replace("data-", "") + "=" + el.getAttribute(k) : "")).filter(Boolean);
      const al = el.getAttribute("aria-label");
      if (al) attrs.push("aria=" + al.replace(/\d+/g, "#").slice(0, 24));
      if (tag === "a") attrs.push("href=" + (el.getAttribute("href") || "").replace(/\d{6,}/g, "ID").slice(0, 30));
      if (attrs.length || el.children.length > 1 || tag === "time" || tag === "button") out.push("  ".repeat(d) + tag + (attrs.length ? " [" + attrs.join(" ") + "]" : ""));
      for (const c of el.children) walk(c, d + (attrs.length || el.children.length > 1 ? 1 : 0));
    };
    walk(root, 0);
    return out;
  };
  const headersToObj = (h) => {
    const o = {};
    try {
      if (!h) return o;
      if (typeof h.forEach === "function" && !Array.isArray(h)) h.forEach((v, k) => { o[k] = v; });
      else if (Array.isArray(h)) for (const [k, v] of h) o[k] = v;
      else Object.assign(o, h);
    } catch (_) {}
    return o;
  };

  let tpl = null; // {method,url,body,headers,id} ※認証ヘッダを含むためメモリ上のみ(保存しない)

  const learn = (req, pid) => {
    if (!pid || !req || !req.url) return;
    const hasId = (req.url || "").includes(pid) || (typeof req.body === "string" && req.body.includes(pid));
    if (!hasId) return;
    tpl = { method: (req.method || "GET").toUpperCase(), url: req.url, body: typeof req.body === "string" ? req.body : null, headers: req.headers || {}, id: pid };
  };

  const onApiText = (text, req) => {
    if (!text || text.length < 2) return;
    let j;
    try { j = JSON.parse(text); } catch (_) { return; }
    const v0 = counters.views, b0 = counters.bookmarks;
    harvestViews(j, 0);
    try {
      const op = ((req && req.url) || "").split("?")[0].split("/").pop() || "?";
      const o = opLog.get(op) || { n: 0, views: 0, bookmarks: 0 };
      o.n++; o.views += counters.views - v0; o.bookmarks += counters.bookmarks - b0; o.size = text.length; o.t = Date.now();
      opLog.delete(op); opLog.set(op, o);
      if (opLog.size > 60) opLog.delete(opLog.keys().next().value);
    } catch (_) {}
    if (req && /TweetActivityQuery/.test(req.url || "")) {
      let u = req.url; try { u = decodeURIComponent(u); } catch (_) {}
      const m = u.match(/"restId":"(\d+)"/);
      if (m) harvestGrid(j, m[1]);
    }
    if (text.length < 1.5e6 && text.length >= 300 && !/live_pipeline|fleetline|avatar_content|BadgeCounts/.test((req && req.url) || "")) {
      recent.push({ req, text }); if (recent.length > 25) recent.shift();
    }
    if (ANALYTICS_RE.test(text) || (text.length < 50000 && [...learned].some((k) => text.toLowerCase().indexOf(k) !== -1))) {
      const pid = pageAnalyticsId() || pendingId();
      harvestAnalytics(j, 0, pid);
      learn(req, pid);
    }
    schedule();
  };

  // ===== TweetActivityQuery(アナリティクス画面が使う実際のAPI) =====
  const QID_KEY = "xps:qid:v1";
  const OP = { id: "vnwexpl0q33_Bky-SROVww" };
  let activityVars = {
    requested_organic_metrics: ["DetailExpands", "Engagements", "Follows", "Impressions", "LinkClicks", "ProfileVisits"],
    requested_promoted_metrics: ["DetailExpands", "Engagements", "Follows", "Impressions", "LinkClicks", "ProfileVisits", "CostPerFollower"],
  };
  let GQL_BASE = "https://x.com/i/api/graphql/"; // 通信から学習する(Xが住所を変えても追従)
  let FEATURES = '{"responsive_web_tweet_analytics_m3_enabled":false}';
  try { OP.id = localStorage.getItem(QID_KEY) || OP.id; } catch (_) {}
  let baseHdr = null; // 他のGraphQL通信から学習した認証ヘッダ。メモリ上のみ(保存しない)
  let lastStatus = null;

  const GRID_MAP = { detailexpands: "detail", engagements: "engagements", profilevisits: "profile", impressions: "impressions", follows: "follow", linkclicks: "link" };
  const harvestGrid = (node, id, depth) => {
    depth = depth || 0;
    if (!node || typeof node !== "object" || depth > 40) return;
    if (Array.isArray(node)) { for (const x of node) harvestGrid(x, id, depth + 1); return; }
    if (Array.isArray(node.datapoints_grid)) {
      const m = {};
      for (const d of node.datapoints_grid) {
        const key = d && typeof d.metric_type === "string" && GRID_MAP[d.metric_type.toLowerCase()];
        if (!key) continue;
        const n = d.metric_value === undefined ? 0 : toNum(d.metric_value);
        if (n !== undefined) m[key] = n;
      }
      for (const key of Object.values(GRID_MAP)) if (m[key] === undefined) m[key] = 0;
      saveStats(id, m);
    }
    for (const k in node) { const x = node[k]; if (x && typeof x === "object") harvestGrid(x, id, depth + 1); }
  };
  const iso = (d) => d.toISOString();
  const buildActivityUrl = (id) => {
    const created = new Date(Number(BigInt(id) >> 22n) + 1288834974657); // ポストIDから投稿時刻
    const from = new Date(created); from.setUTCMinutes(0, 0, 0);
    const vars = Object.assign({}, activityVars, {
      restId: String(id), from_time: iso(from), to_time: iso(new Date()),
      first_48_hours_time: iso(new Date(from.getTime() + 48 * 3600e3)),
    });
    return GQL_BASE + OP.id + "/TweetActivityQuery?variables=" +
      encodeURIComponent(JSON.stringify(vars)) + "&features=" + encodeURIComponent(FEATURES);
  };
  const noteReq = (req) => {
    try {
      const url = req.url || "";
      if ((req.method || "GET").toUpperCase() !== "GET" || !/\/graphql\//.test(url)) return;
      const g = url.match(/^(https:\/\/[^/?#]+\/(?:i\/api\/)?graphql\/)/);
      if (g) GQL_BASE = g[1];
      const h = {};
      for (const k in req.headers) h[k.toLowerCase()] = req.headers[k];
      if (h.authorization) baseHdr = h;
      const q = url.match(/\/graphql\/([\w-]+)\/TweetActivityQuery/);
      if (q) {
        OP.id = q[1]; try { localStorage.setItem(QID_KEY, q[1]); } catch (_) {}
        const v = url.match(/[?&]variables=([^&]+)/), f = url.match(/[?&]features=([^&]+)/);
        try {
          const vars = JSON.parse(decodeURIComponent(v[1]));
          if (vars.requested_organic_metrics) activityVars.requested_organic_metrics = vars.requested_organic_metrics;
          if (vars.requested_promoted_metrics) activityVars.requested_promoted_metrics = vars.requested_promoted_metrics;
          if (f) FEATURES = decodeURIComponent(f[1]);
        } catch (_) {}
      }
    } catch (_) {}
  };

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const isReq = typeof Request !== "undefined" && input instanceof Request;
        const url = String(isReq ? input.url : (input && input.href) || input || "");
        p.then((r) => logNet("F", url, r.status, r.headers.get("content-type"), r.headers.get("content-length"))).catch(() => {});
        if (isApi(url)) {
          const req = {
            url,
            method: (init && init.method) || (isReq && input.method) || "GET",
            headers: headersToObj((init && init.headers) || (isReq && input.headers)),
            body: init && typeof init.body === "string" ? init.body : null,
          };
          noteReq(req);
          p.then((r) => {
            if (/json/.test(r.headers.get("content-type") || "")) r.clone().text().then((t) => onApiText(t, req)).catch(() => {});
          }).catch(() => {});
        }
      } catch (_) {}
      return p;
    };
  }

  const xhrInfo = new WeakMap();
  const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send, xh = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) {
    xhrInfo.set(this, { method: String(method || "GET"), url: String(url || ""), headers: {}, body: null });
    return xo.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    const i = xhrInfo.get(this); if (i) i.headers[k] = v;
    return xh.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const i = xhrInfo.get(this);
    if (i && !i.hooked) {
      i.hooked = true;
      i.body = typeof body === "string" ? body : null;
      this.addEventListener("load", () => {
        try {
          logNet("X", i.url, this.status, this.getResponseHeader("content-type"), (this.responseText || "").length);
          if (!isApi(i.url)) return;
          noteReq(i);
          if (this.responseType === "" || this.responseType === "text") onApiText(this.responseText, i);
          else if (this.responseType === "json" && this.response) onApiText(JSON.stringify(this.response), i);
        } catch (_) {}
      });
    }
    return xs.apply(this, arguments);
  };

  // ===== 自動取得(アナリティクスを一度開いて雛形ができた後) =====
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const queue = [], queued = new Set(), attempted = new Map(), sent = [];
  let pumping = false, pausedUntil = 0;
  const fresh = (id) => {
    const s = store.get(id);
    return !!(s && s.engagements !== undefined && s.follow !== undefined && Date.now() - (s.t || 0) < CFG.ttlMs);
  };
  const replay = async (id) => {
    if (baseHdr) {
      const res = await origFetch(buildActivityUrl(id), { method: "GET", headers: baseHdr, credentials: "include" });
      lastStatus = { id, status: res.status, t: Date.now() };
      if (!res.ok) throw new Error("HTTP " + res.status);
      harvestGrid(JSON.parse(await res.text()), id);
      return;
    }
    const sub = (s) => (s && tpl.id ? s.split(tpl.id).join(id) : s);
    const get = tpl.method === "GET" || tpl.method === "HEAD";
    const res = await origFetch(sub(tpl.url), {
      method: tpl.method, headers: tpl.headers, body: get ? undefined : sub(tpl.body), credentials: "include",
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    harvestAnalytics(JSON.parse(await res.text()), 0, id);
  };
  const pump = async () => {
    if (pumping || !CFG.autoFetch || (!tpl && !baseHdr) || !origFetch) return;
    pumping = true;
    try {
      while (queue.length) {
        const now = Date.now();
        if (now < pausedUntil) break;
        while (sent.length && now - sent[0] > 3600e3) sent.shift();
        if (sent.length >= CFG.maxPerHour) break;
        const id = queue.shift(); queued.delete(id);
        if (fresh(id)) continue;
        sent.push(now); attempted.set(id, now);
        try { await replay(id); schedule(); }
        catch (e) { lastStatus = Object.assign(lastStatus || { id }, { error: String(e && e.message || e), t: Date.now() }); pausedUntil = Date.now() + CFG.pauseMs; break; }
        await sleep(CFG.minDelayMs + Math.random() * CFG.jitterMs);
      }
    } finally { pumping = false; }
  };
  const enqueue = (id) => {
    if (!CFG.autoFetch || (!tpl && !baseHdr) || queued.has(id) || fresh(id)) return;
    if (Date.now() - (attempted.get(id) || 0) < CFG.retryMs) return;
    queued.add(id); queue.push(id);
  };

  // ===== 描画 =====
  const ME_KEY = "xps:me:v1";
  let meCache = null;
  try { meCache = localStorage.getItem(ME_KEY); } catch (_) {}
  const myHandle = () => {
    let h = null;
    const b = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    const m = b && (b.textContent || "").match(/@([A-Za-z0-9_]+)/);
    if (m) h = m[1].toLowerCase();
    if (!h) { // メニューが縮んで名前が出ない幅でも、プロフィールへのリンクから取る
      const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      const hh = a && (a.getAttribute("href") || "").split("/")[1];
      if (hh) h = hh.toLowerCase();
    }
    if (!h) { // data-testidが無い画面: ナビ内の「/ハンドル」だけのリンク(既知のページ名は除く)
      const ROUTES = new Set(["home", "explore", "notifications", "messages", "i", "settings", "compose", "search", "jobs", "communities", "premium", "grok", "bookmarks", "lists", "topics", "tos", "privacy", "login", "signup", "intent"]);
      for (const l of document.querySelectorAll('header a[href^="/"], nav a[href^="/"]')) {
        const m = (l.getAttribute("href") || "").match(/^\/([A-Za-z0-9_]{1,15})$/);
        if (m && !ROUTES.has(m[1].toLowerCase())) { h = m[1].toLowerCase(); break; }
      }
    }
    if (h && h !== meCache) { meCache = h; try { localStorage.setItem(ME_KEY, h); } catch (_) {} }
    return meCache;
  };
  const authorHandle = (article) => {
    const a = article.querySelector('[data-testid="User-Name"] a[href^="/"]');
    let h = a && (a.getAttribute("href") || "").split("/")[1];
    if (!h) { const info = permalinkInfo(article); h = info && info.handle; } // 投稿へのリンク(/ハンドル/status/ID)から
    if (!h) { // 最後の手段: 最初のプロフィールリンク(/ハンドル)
      for (const l of article.querySelectorAll('a[href^="/"]')) {
        const m = (l.getAttribute("href") || "").match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
        if (m) { h = m[1]; break; }
      }
    }
    return h ? h.toLowerCase() : null;
  };
  const permalinkInfo = (article) => {
    const t = article.querySelector("a time");
    const timed = t && t.closest("a");
    const links = timed ? [timed] : [...article.querySelectorAll('a[href*="/status/"]')];
    for (const l of links) {
      const href = (l.getAttribute("href") || "").replace(/^https?:\/\/[^/]+/, "");
      const m = href.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?(?:[?#].*)?$/);
      if (m) return { handle: m[1].toLowerCase(), id: m[2] };
      const m2 = href.match(/\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?(?:[?#].*)?$/);
      if (m2) return { handle: null, id: m2[1] };
    }
    return null;
  };
  const permalinkId = (article) => { const i = permalinkInfo(article); return i ? i.id : null; };
  const REPLY = '[data-testid="reply"], [aria-label$=". Reply"], [aria-label$="件の返信"], [aria-label="Reply"]';
  // 10万未満はそのまま、以上は「12.3万」「123万」「1.2億」(列幅に収めるため)
  const trim1 = (x) => (Math.round(x * 10) / 10).toString();
  const fmt = (n) => {
    if (n === undefined) return "—";
    if (!isJa()) {
      return n < 1e5 ? n.toLocaleString("en-US")
        : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
    }
    if (n < 1e5) return n.toLocaleString("ja-JP");
    if (n < 1e6) return trim1(n / 1e4) + "万";
    if (n < 1e8) return Math.floor(n / 1e4).toLocaleString("ja-JP") + "万";
    return trim1(n / 1e8) + "億";
  };

  // 表示言語: Xの表示言語(html lang)、なければブラウザの言語。日本語以外は英語表示
  const isJa = () => (document.documentElement.lang || navigator.language || "").toLowerCase().startsWith("ja");
  const LABELS_TXT = {
    imp: ["インプレッション", "Impressions"], eng: ["エンゲージメント", "Engagements"], bkm: ["ブックマーク", "Bookmarks"],
    prof: ["プロフィールアクセス", "Profile visits"], det: ["詳細クリック", "Detail expands"],
    fol: ["フォロー", "Follows"], lnk: ["リンククリック", "Link clicks"],
  };
  const labelOf = (key) => LABELS_TXT[key][isJa() ? 0 : 1];
  const SVGNS = "http://www.w3.org/2000/svg";
  const ICONS = {
    imp:  { fill: true,  d: "M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z" },
    eng:  { fill: false, d: "M9 9l5 12 1.8-5.2L21 14 9 9z" },
    prof: { fill: false, d: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 3.6-7 8-7s8 3 8 7" },
    det:  { fill: false, d: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" },
    bkm:  { fill: false, d: "M6 3h12a1 1 0 011 1v17l-7-4-7 4V4a1 1 0 011-1z" },
    fol:  { fill: false, d: "M15 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M8.5 11a4 4 0 100-8 4 4 0 000 8zM20 8v6M23 11h-6" },
    lnk:  { fill: false, d: "M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71" },
  };
  const icon = (key) => {
    const c = ICONS[key];
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("aria-hidden", "true");
    svg.style.flex = "none";
    const path = document.createElementNS(SVGNS, "path");
    path.setAttribute("d", c.d);
    if (c.fill) path.setAttribute("fill", "currentColor");
    else { path.setAttribute("fill", "none"); path.setAttribute("stroke", "currentColor"); path.setAttribute("stroke-width", "2"); path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round"); }
    svg.appendChild(path);
    return svg;
  };

  const COUNTED = REPLY + ', [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"]';
  const iconLeft = (root) => {
    const svg = root && root.querySelector("svg");
    return svg ? svg.getBoundingClientRect().left : NaN;
  };
  // Xの4列(返信/リポスト/いいね/Grok)のアイコン位置にそろえ、Xの回数表示と同じフォントにする
  const alignRow = (bar, el) => {
    const q = (sel) => bar.querySelector(sel);
    const xs = [
      iconLeft(q(REPLY)),
      iconLeft(q('[data-testid="retweet"], [data-testid="unretweet"]')),
      iconLeft(q('[data-testid="like"], [data-testid="unlike"]')),
      iconLeft(q('[aria-label="Grok actions"], [aria-label="Explain this post"]')),
    ];
    if (!xs.slice(0, 3).every((x) => Number.isFinite(x))) {
      const all = [...bar.querySelectorAll(INTERACTIVE)].filter((e) => e.querySelector("svg"));
      const slots = all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
      const alt = slots.slice(0, 4).map(iconLeft);
      while (alt.length < 4) alt.push(NaN);
      xs.splice(0, 4, ...alt);
    }
    const ok3 = xs.slice(0, 3).every((x) => Number.isFinite(x)) && xs[1] - xs[0] > 10 && xs[2] - xs[1] > 10;
    let tpl, pad = 0;
    if (ok3) {
      if (!(Number.isFinite(xs[3]) && xs[3] - xs[2] > 10)) xs[3] = xs[2] + (xs[2] - xs[1]); // Grokが無ければ等間隔
      pad = Math.max(0, Math.round(xs[0] - el.getBoundingClientRect().left));
      tpl = [xs[1] - xs[0], xs[2] - xs[1], xs[3] - xs[2]].map((d) => Math.round(d) + "px").join(" ") + " minmax(0,1fr)";
    } else {
      tpl = "repeat(4,minmax(0,1fr))";
    }
    el.style.paddingLeft = pad + "px";
    el.style.gridTemplateColumns = tpl;
    // Xの回数表示(例: いいね数)の実際のフォントを写す
    let fontDone = false;
    const copyFont = (leaf) => {
      const cs = getComputedStyle(leaf);
      if (cs.fontSize) el.style.fontSize = cs.fontSize;
      if (cs.fontFamily) el.style.fontFamily = cs.fontFamily;
      if (cs.lineHeight && cs.lineHeight !== "normal") el.style.lineHeight = cs.lineHeight;
      fontDone = true;
    };
    for (const c of bar.querySelectorAll(COUNTED)) {
      const live = c.querySelector('[data-testid="app-text-transition-container"]') || c;
      const leaf = [...live.querySelectorAll("span")].find((x) => !x.children.length && x.textContent.trim());
      if (!leaf) continue;
      copyFont(leaf);
      break;
    }
    if (!fontDone) { // data-testidが無い場合: 数字だけの葉要素から写す
      const leaf = [...bar.querySelectorAll("span")].find((x) => !x.children.length && /^[\d,.]+[KMB万億]?$/.test(x.textContent.trim()));
      if (leaf) copyFont(leaf);
    }
  };

  const ACTIONS = COUNTED + ', [data-testid="bookmark"], [data-testid="removeBookmark"]';
  const INTERACTIVE = 'button, [role="button"], a[role="link"]';
  // アクションバー(返信・リポスト・いいね等が並ぶ行)を探す。部品名が変わっても動くよう段階的に探す
  const findBar = (article) => {
    const groups = [...article.querySelectorAll('[role="group"]')];
    let g = groups.filter((x) => x.querySelector(ACTIONS));
    if (!g.length) g = groups.filter((x) => x.querySelectorAll(INTERACTIVE).length >= 3 && !x.querySelector("article"));
    return g.length ? g[g.length - 1] : null;
  };

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedule()) : null;
  const watched = new WeakSet();

  let inlineInfo = [];
  const scanInline = () => {
    const out = [];
    try {
      if (window.__INITIAL_STATE__) harvestViews(window.__INITIAL_STATE__, 0);
      for (const sc of document.querySelectorAll("script:not([src])")) {
        const t = sc.textContent || "";
        if (t.length < 2000) continue;
        const rec = { len: t.length, head: t.slice(0, 40).replace(/\s+/g, " "), views: /"views"\s*:\s*\{\s*"count"/.test(t), bkm: /bookmark_count/.test(t), harvested: false };
        try {
          const i = t.indexOf("{"), k = t.lastIndexOf("}");
          if (i >= 0 && k > i && (rec.views || rec.bkm)) { harvestViews(JSON.parse(t.slice(i, k + 1)), 0); rec.harvested = true; }
        } catch (_) {}
        out.push(rec); if (out.length >= 8) break;
      }
    } catch (_) {}
    inlineInfo = out;
    schedule();
  };
  document.addEventListener("DOMContentLoaded", scanInline);
  window.addEventListener("load", scanInline);

  const draw = () => {
    scrapeDialog();
    const me = myHandle();
    for (const article of document.querySelectorAll("article")) {
      const bar = findBar(article);
      if (!bar) continue;
      if (ro && !watched.has(bar)) { watched.add(bar); ro.observe(bar); }
      const id = permalinkId(article);
      let el = bar.parentElement && bar.parentElement.querySelector(":scope > [" + MARK + "]");
      if (!id) { if (el) el.remove(); continue; }

      const s = store.get(id) || {};
      const imp = s.impressions !== undefined ? s.impressions : views.get(id);
      const own = !!me && authorHandle(article) === me;
      const hasDetail = s.engagements !== undefined || s.profile !== undefined || s.detail !== undefined;
      if (own) enqueue(id);

      let items;
      if (own || hasDetail) {
        items = [["imp", imp], ["eng", s.engagements], ["bkm", bookmarks.get(id)], ["prof", s.profile],
          ["det", s.detail, true], ["fol", s.follow], ["lnk", s.link]]; // true = 2段目の先頭
      } else if (imp !== undefined || bookmarks.has(id)) {
        items = [["imp", imp], ["bkm", bookmarks.get(id)]].filter((x) => x[1] !== undefined);
      } else { if (el) el.remove(); continue; }

      const missing = own && !hasDetail;
      const sig = id + "|" + items.map((x) => x[1]).join(",") + "|" + missing + "|" + !!tpl;
      if (!el) {
        el = document.createElement("div");
        el.setAttribute(MARK, id);
        el.style.cssText = "display:grid;margin-top:6px;row-gap:4px;padding:0 0 8px;font-size:13px;line-height:16px;" +
          "color:rgb(113,118,123);font-family:inherit;white-space:nowrap;width:100%;box-sizing:border-box;";
        bar.insertAdjacentElement("afterend", el);
      } else if (el.previousElementSibling !== bar) {
        bar.insertAdjacentElement("afterend", el);
      }
      alignRow(bar, el);
      if (el.getAttribute("data-sig") === sig) continue;
      el.setAttribute("data-sig", sig);
      el.setAttribute(MARK, id);
      el.textContent = "";
      el.title = missing
        ? (isJa() ? "取得待ちです(しばらくすると自動で取得します)" : "Waiting to fetch (loads automatically in a moment)")
        : "";
      for (const [key, v, newRow] of items) {
        const sp = document.createElement("span");
        sp.style.cssText = "display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden;" + (newRow ? "grid-column-start:1;" : "");
        sp.title = labelOf(key) + (v !== undefined ? ": " + v.toLocaleString(isJa() ? "ja-JP" : "en-US") : "");
        sp.appendChild(icon(key));
        const b = document.createElement("span");
        b.textContent = fmt(v);
        sp.appendChild(b);
        el.appendChild(sp);
      }
    }
    pump();
  };

  let queuedDraw = false;
  function schedule() {
    if (queuedDraw) return;
    queuedDraw = true;
    setTimeout(() => {
      queuedDraw = false;
      try { draw(); } catch (e) { lastError = String((e && e.stack) || e).slice(0, 600); }
    }, 150);
  }

  window.__xps = {
    dump: () => Object.fromEntries(store),
    template: () => tpl && { method: tpl.method, url: tpl.url, id: tpl.id },
    config: CFG,
    diag: () => ({
      version: VERSION, lang: document.documentElement.lang, path: location.pathname,
      me: myHandle(), gqlBase: GQL_BASE, hasAuthHeaders: !!baseHdr, lastError,
      fetch: { last: lastStatus, pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null, queue: queue.length },
      sizes: { views: views.size, bookmarks: bookmarks.size, store: store.size },
      ops: [...opLog.entries()].slice(-15).map(([k, v]) => [k, v.n, "views:" + v.views, "bkm:" + v.bookmarks]),
      sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
      inline: inlineInfo,
      perf: (() => { try { return performance.getEntriesByType("resource").filter((e) => /graphql|\/i\/api\/|api\.(x|twitter)\.com/.test(e.name) && !/live_pipeline|fleetline|BadgeCounts/.test(e.name)).slice(-25).map((e) => [e.initiatorType, e.name.split("?")[0].split("/").slice(-2).join("/"), Math.round(e.decodedBodySize / 1000) + "k"]); } catch (_) { return null; } })(),
      net: netLog.filter((n) => !/live_pipeline|fleetline|BadgeCounts|hashflags/.test(n[2])).slice(-14),
      outline: (() => {
        const a = [...document.querySelectorAll("article")].find((x) => !findBar(x)) || null;
        return a ? outline(a) : null;
      })(),
      articles: [...document.querySelectorAll("article")].slice(0, 6).map((a) => {
        const id = permalinkId(a), au = authorHandle(a);
        return {
          bars: findBar(a) ? 1 : 0,
          id, author: au, own: !!au && au === myHandle(),
          imp: id ? (store.get(id) && store.get(id).impressions !== undefined ? store.get(id).impressions : views.get(id)) : null,
          bkm: id ? bookmarks.get(id) : null, row: !!a.querySelector("[" + MARK + "]"),
          inStore: id ? store.has(id) : null, queued: id ? queued.has(id) : null,
          triedAgoSec: id && attempted.get(id) ? Math.round((Date.now() - attempted.get(id)) / 1000) : null,
        };
      }),
    }),
    status: () => ({ hasAuthHeaders: !!baseHdr, queryId: OP.id, queued: queue.length, pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null, last: lastStatus }),
    show: (name) => {
      const r = [...recent].reverse().find((x) => (x.req.url || "").includes(name || "TweetActivityQuery"));
      if (!r) return null;
      let url = r.req.url; try { url = decodeURIComponent(url); } catch (_) {}
      return { method: r.req.method, url, body: r.text };
    },
    debug: () => {
      const id = pageAnalyticsId(), st = (id && store.get(id)) || {};
      const nums = ["impressions", "engagements", "profile", "detail"].map((m) => [m, st[m]]).filter((x) => x[1] !== undefined);
      return {
        pageId: id, path: location.pathname, dialog: !!dialogEl(),
        dialogText: dialogEl() ? (dialogEl().textContent || "").slice(0, 80) : null,
        lastClick, learnedKeys: JSON.parse(localStorage.getItem(KEYS_KEY) || "{}"),
        recent: recent.map((r) => ({
          method: r.req.method, url: (r.req.url || "").slice(0, 160), size: r.text.length,
          hasId: !!id && (r.text.includes(id) || (r.req.url || "").includes(id)),
          matches: nums.filter(([, v]) => r.text.includes(String(v))).map(([m]) => m),
        })),
      };
    },
    _internal: { onApiText, learnFromScrape, harvestAnalytics, scrapeDialog, harvestViews, saveStats, store, views },
  };
  window.addEventListener("resize", schedule);
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  schedule();
})();
