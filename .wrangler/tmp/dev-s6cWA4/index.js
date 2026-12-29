var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// server/index.js
import { DurableObject } from "cloudflare:workers";
var FROM = "Rattle <hello@rattlegame.com>";
var DAILY_EMAILS = 90;
var EMAIL = /^[^\s@"<>(),;:\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
var SESSION = /^([0-9a-f]{64})\.([0-9a-f]{48})$/;
var DAY = /^[LRS]?(\d{4}-\d\d-\d\d)$/;
var ID = /^[0-9a-f]{12}$/;
var KEY = /^(b:best[A-Za-z0-9]{0,24}|r:[A-Z0-9-]{5,24}|d:[LRS]?\d{4}-\d\d-\d\d|v:[A-Za-z0-9-]{5,24}|s:(me|names|cfg|mute|pid))$/;
var num = /* @__PURE__ */ __name((x, lo, hi) => Number.isFinite(x) && x >= lo && x <= hi, "num");
var isObj = /* @__PURE__ */ __name((o) => !!o && typeof o === "object" && !Array.isArray(o), "isObj");
var OLD_DAYS = "2027-01-07";
var FIRST_DAY = "2026-12-27";
var newer = {
  b: /* @__PURE__ */ __name((a, b) => b > a, "b"),
  r: /* @__PURE__ */ __name((a, b) => (b.t || b.at) > (a.t || a.at), "r"),
  d: /* @__PURE__ */ __name((a, b) => !!a.late && !b.late, "d"),
  // one try a day: the first result stays
  v: /* @__PURE__ */ __name((a, b) => b.at > a.at, "v"),
  s: /* @__PURE__ */ __name((a, b, first) => !first, "s")
  // a phone that has just joined takes over the saved settings
};
var fits = /* @__PURE__ */ __name((k, v) => k[0] === "b" ? num(v, 0, 9e6) : k[0] === "s" ? v !== null : isObj(v) && (k[0] !== "r" || num(v.at, 0, 1e14) && (v.t === void 0 || num(v.t, 0, 1e14))) && (k[0] !== "v" || num(v.at, 1, 1e14)) && (k[0] !== "d" || num(v.p, 0, 9e6)), "fits");
var hex = /* @__PURE__ */ __name((b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""), "hex");
var random = /* @__PURE__ */ __name((n) => hex(crypto.getRandomValues(new Uint8Array(n))), "random");
var sha = /* @__PURE__ */ __name(async (t) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))), "sha");
var HOUR = 36e5;
var Vault = class extends DurableObject {
  static {
    __name(this, "Vault");
  }
  /* a new six-digit code, good for 10 minutes and 5 tries; at most 4 an hour and 8 a day for one address */
  async code() {
    const kv = this.ctx.storage.kv, now = Date.now(), sent = (kv.get("sent") || []).filter((t) => t > now - 24 * HOUR);
    if (sent.length >= 8 || sent.filter((t) => t > now - HOUR).length >= 4) return { status: 429 };
    let n;
    do
      n = crypto.getRandomValues(new Uint32Array(1))[0];
    while (n >= 4294e6);
    const code = String(n % 1e6).padStart(6, "0");
    kv.put("sent", [...sent, now]);
    kv.put("code", { code, until: now + 10 * 6e4, tries: 0 });
    if (kv.get("n") === void 0) await this.ctx.storage.setAlarm(now + 25 * HOUR);
    return { status: 200, code };
  }
  /* an address that was typed but never confirmed leaves nothing behind */
  async alarm() {
    if (this.ctx.storage.kv.get("n") === void 0) await this.ctx.storage.deleteAll();
  }
  async enter(code) {
    const kv = this.ctx.storage.kv, sql = this.ctx.storage.sql, c = kv.get("code");
    if (!c || c.until < Date.now() || c.tries >= 5) return { status: 410 };
    if (c.code !== code) {
      kv.put("code", { ...c, tries: c.tries + 1 });
      return { status: 403 };
    }
    kv.delete("code");
    if (kv.get("n") === void 0) {
      sql.exec("CREATE TABLE items (k TEXT PRIMARY KEY, v TEXT NOT NULL, n INTEGER NOT NULL) WITHOUT ROWID");
      sql.exec("CREATE TABLE phones (t TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID");
      kv.put("n", 0);
      kv.put("count", 0);
    }
    const token = random(24);
    sql.exec("INSERT INTO phones (t, at) VALUES (?, ?)", await sha(token), Date.now());
    sql.exec("DELETE FROM phones WHERE t NOT IN (SELECT t FROM phones ORDER BY at DESC LIMIT 30)");
    return { status: 200, token };
  }
  async signedIn(token) {
    return this.ctx.storage.kv.get("n") !== void 0 && this.ctx.storage.sql.exec("SELECT 1 FROM phones WHERE t = ?", await sha(token)).toArray().length > 0;
  }
  /* items: [[key, value, first?]]. Answers everything saved since the phone's last visit (seq), and what was kept instead of its own. */
  async sync({ token, seq, items }) {
    if (!await this.signedIn(token)) return { status: 401 };
    const kv = this.ctx.storage.kv, sql = this.ctx.storage.sql;
    let n = kv.get("n");
    if (!num(seq, 0, n)) seq = 0;
    let count = kv.get("count");
    const was = count, next = n + 1, out = /* @__PURE__ */ new Map(), took = /* @__PURE__ */ new Set();
    for (const [k, v, first] of items) {
      const row = sql.exec("SELECT v FROM items WHERE k = ?", k).toArray()[0], s = JSON.stringify(v);
      if (row && (row.v === s || !newer[k[0]](JSON.parse(row.v), v, first))) {
        if (row.v !== s) out.set(k, row.v);
        continue;
      }
      if (!row && ++count > 3e4) {
        count--;
        continue;
      }
      sql.exec("INSERT INTO items (k, v, n) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, n = excluded.n", k, s, next);
      took.add(k);
    }
    if (seq < n) {
      for (const r of sql.exec("SELECT k, v FROM items WHERE n > ? AND n <= ?", seq, n)) if (!took.has(r.k)) out.set(r.k, r.v);
    }
    if (took.size) {
      kv.put("n", n = next);
      if (count !== was) kv.put("count", count);
    }
    return { status: 200, body: `{"seq":${n},"items":[${[...out].map(([k, v]) => `[${JSON.stringify(k)},${v}]`).join(",")}]}` };
  }
  async leave(token) {
    if (await this.signedIn(token)) this.ctx.storage.sql.exec("DELETE FROM phones WHERE t = ?", await sha(token));
    return { status: 200 };
  }
  async wipe(token) {
    if (!await this.signedIn(token)) return { status: 401 };
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return { status: 200 };
  }
};
var Days = class extends DurableObject {
  static {
    __name(this, "Days");
  }
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS days (seq INTEGER PRIMARY KEY, day TEXT NOT NULL, id TEXT NOT NULL, e TEXT NOT NULL, UNIQUE (day, id))");
  }
  /* made once and never shown: without it nobody can test whether an address has an account */
  async pepper() {
    const kv = this.ctx.storage.kv;
    let p = kv.get("pepper");
    if (!p) kv.put("pepper", p = random(32));
    return p;
  }
  /* one count for everybody, so nobody can run up the email account; per visitor it is kept in memory only */
  async mayEmail(ip) {
    const kv = this.ctx.storage.kv, day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10), e = kv.get("emails");
    if (this.day !== day) {
      this.day = day;
      this.ips = /* @__PURE__ */ new Map();
    }
    const c = e?.day === day ? e.c : 0, mine = this.ips.get(ip) || 0;
    if (mine >= 10) return 429;
    if (c >= DAILY_EMAILS) return 507;
    this.ips.set(ip, mine + 1);
    kv.put("emails", { day, c: c + 1 });
    return 200;
  }
  /* the first result a player sends for a day stays */
  async sync({ since, put, email }) {
    const sql = this.ctx.storage.sql;
    for (const [day, id, e] of put) {
      if (sql.exec("SELECT 1 FROM days WHERE day = ? AND id = ?", day, id).toArray().length || sql.exec("SELECT count(*) AS c FROM days WHERE day = ?", day).one().c >= 3e3) continue;
      sql.exec("INSERT INTO days (day, id, e) VALUES (?, ?, ?)", day, id, JSON.stringify(e));
    }
    const rows = sql.exec("SELECT seq, day, id, e FROM days WHERE seq > ? ORDER BY seq LIMIT 1000", since).toArray();
    const old = new Date(Date.now() - 23 * 864e5).toISOString().slice(0, 10);
    return { status: 200, body: JSON.stringify({ email, seq: rows.at(-1)?.seq ?? since, more: rows.length === 1e3, items: rows.map((r) => {
      const e = JSON.parse(r.e);
      if (r.day.replace(/^[LRS]/, "") < old) {
        delete e.l;
        delete e.x;
      }
      return [r.day, r.id, e];
    }) }) };
  }
};
function dayEntry(x) {
  if (!Array.isArray(x)) return null;
  const [day, id, e] = x, date = DAY.exec(day)?.[1], now = Date.now();
  if (!date || !ID.test(id) || !isObj(e) || typeof e.n !== "string" || !e.n.trim() || !num(e.t, 1, now + 864e5) || !num(e.p, 0, 2e4) || !num(e.c, 0, 1e3)) return null;
  if (date < FIRST_DAY || date > new Date(now + 864e5).toISOString().slice(0, 10)) return null;
  const words = typeof e.l === "string" && e.l.length <= 3e3 && /^[a-z ]*$/.test(e.l);
  if (words ? date < new Date(now - 24 * 864e5).toISOString().slice(0, 10) : date >= OLD_DAYS) return null;
  return [day, id, {
    n: e.n.trim().slice(0, 14),
    t: e.t,
    p: e.p,
    c: e.c,
    s: !!e.s,
    ...num(e.m, 1, 9e6) ? { m: e.m } : {},
    ...words ? { l: e.l } : {},
    ...words && Array.isArray(e.x) && e.x.length < 500 && e.x.every((y) => num(y, 0, 9e6)) ? { x: e.x } : {}
  }];
}
__name(dayEntry, "dayEntry");
var pepper;
async function vaultOf(env, email) {
  pepper ??= await env.DAYS.get(env.DAYS.idFromName("all")).pepper();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(email)));
}
__name(vaultOf, "vaultOf");
async function sendCode(env, to, code) {
  const c = code.slice(0, 3) + " " + code.slice(3);
  const r = await fetch(env.RESEND_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: [to],
      subject: `Your Rattle code is ${code}`,
      text: `Your Rattle sign-in code is ${code}

Type it into Rattle in the next 10 minutes to get your scores.

If you didn't ask for this, you can ignore it. Nobody can sign in without the code.`,
      html: `<div style="font-family:sans-serif;font-size:16px;color:#2c1a0a"><p>Your Rattle sign-in code is</p><p style="font-size:32px;font-weight:bold;letter-spacing:2px">${c}</p><p>Type it into Rattle in the next 10 minutes to get your scores.</p><p style="color:#666">If you didn\u2019t ask for this, you can ignore it. Nobody can sign in without the code.</p></div>`
    })
  });
  if (!r.ok) console.error("email", r.status);
  return r.ok;
}
__name(sendCode, "sendCode");
async function answer(req, env) {
  const path = new URL(req.url).pathname, no = /* @__PURE__ */ __name((status) => ({ status }), "no"), ip = req.headers.get("CF-Connecting-IP") || "x";
  if (req.method !== "POST") return no(405);
  if (env.LIMIT && !(await env.LIMIT.limit({ key: ip })).success) return no(429);
  const text = await req.text();
  if (text.length > 2e6) return no(413);
  let b;
  try {
    b = JSON.parse(text);
  } catch {
    return no(400);
  }
  if (!isObj(b)) return no(400);
  const days = env.DAYS.get(env.DAYS.idFromName("all")), vault = /* @__PURE__ */ __name((name) => env.VAULT.get(env.VAULT.idFromName(name)), "vault");
  if (path === "/api/days") {
    if (!Array.isArray(b.put) || b.put.length > 500) return no(400);
    return days.sync({ since: num(b.since, 0, 1e12) ? b.since : 0, put: b.put.map(dayEntry).filter(Boolean), email: !!env.RESEND_KEY });
  }
  if (path === "/api/email" || path === "/api/enter") {
    if (!env.RESEND_KEY) return no(503);
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (email.length > 200 || !EMAIL.test(email)) return no(400);
    const name = await vaultOf(env, email);
    if (path === "/api/enter") {
      if (typeof b.code !== "string" || !/^\d{6}$/.test(b.code)) return no(403);
      const r2 = await vault(name).enter(b.code);
      return r2.token ? { status: 200, body: JSON.stringify({ key: name + "." + r2.token }) } : r2;
    }
    const may = await days.mayEmail(ip);
    if (may !== 200) return no(may);
    const r = await vault(name).code();
    if (!r.code) return r;
    return no(await sendCode(env, email, r.code) ? 200 : 502);
  }
  const m = SESSION.exec(b.key);
  if (!m) return no(401);
  if (path === "/api/leave") return vault(m[1]).leave(m[2]);
  if (path === "/api/wipe") return vault(m[1]).wipe(m[2]);
  if (path !== "/api/save") return no(404);
  if (!Array.isArray(b.items) || b.items.length > 500) return no(400);
  return vault(m[1]).sync({ token: m[2], seq: b.seq, items: b.items.filter((x) => Array.isArray(x) && typeof x[0] === "string" && KEY.test(x[0]) && x[1] !== void 0 && fits(x[0], x[1]) && JSON.stringify(x[1]).length <= 9e3) });
}
__name(answer, "answer");
var OLD = "https://gikk34.github.io";
var server_default = {
  async fetch(req, env) {
    const old = new URL(req.url).pathname === "/api/days" && req.headers.get("Origin") === OLD;
    const h = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...old ? { "Access-Control-Allow-Origin": OLD, "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" } : {} };
    if (req.method === "OPTIONS") return new Response(null, { status: old ? 204 : 403, headers: h });
    let r;
    try {
      r = await answer(req, env);
    } catch (e) {
      console.error(e.message);
      r = { status: 503 };
    }
    return new Response(r.body ?? "{}", { status: r.status, headers: h });
  }
};

// ../work/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../work/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-dU5nl2/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = server_default;

// ../work/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-dU5nl2/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  Days,
  Vault,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
