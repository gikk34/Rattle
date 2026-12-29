/* The online part of Rattle: it keeps players' scores and the daily leaderboards. Cloudflare serves the game's files
   itself and only sends /api/ here. Two kinds of storage, both Durable Objects with their own small database:
   Vault, one per email address that has signed in: that player's bests, rounds, daily results and settings, one row each.
   Days, one for everybody: every finished daily, and the secret that scrambles email addresses.
   The address itself is never stored. A vault's name is a keyed hash of it, and only the email service sees the address,
   to deliver the sign-in code. Needs one secret, RESEND_KEY; without it signing in is off and the rest still works. */
import { DurableObject } from 'cloudflare:workers';

const FROM = 'Rattle <hello@rattlegame.com>', DAILY_EMAILS = 90; // Resend's free plan stops at 100 a day
const EMAIL = /^[^\s@"<>(),;:\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/, SESSION = /^([0-9a-f]{64})\.([0-9a-f]{48})$/, DAY = /^[LRS]?(\d{4}-\d\d-\d\d)$/, ID = /^[0-9a-f]{12}$/;
const KEY = /^(b:best[A-Za-z0-9]{0,24}|r:[A-Z0-9-]{5,24}|d:[LRS]?\d{4}-\d\d-\d\d|v:[A-Za-z0-9-]{5,24}|s:(me|names|cfg|mute|pid))$/;
const num = (x, lo, hi) => Number.isFinite(x) && x >= lo && x <= hi, isObj = o => !!o && typeof o === 'object' && !Array.isArray(o);
/* dailies from before online saving have no words left on the phones, so for those days alone a bare score is accepted */
const OLD_DAYS = '2027-01-07', FIRST_DAY = '2026-12-27';
/* from this day the daily puzzle has new rules, and a result under them carries r: 2. One from a page opened before the change doesn't, and isn't kept */
const CLASSIC = '2027-01-01', RULES = 3;

/* should b, just sent, replace the saved a? */
const newer = {
  b: (a, b) => b > a,
  r: (a, b) => (b.t || b.at) > (a.t || a.at),
  d: (a, b) => !!a.late && !b.late, // one try a day: the first result stays
  v: (a, b) => b.at > a.at,
  s: (a, b, first) => !first, // a phone that has just joined takes over the saved settings
};
const fits = (k, v) => k[0] === 'b' ? num(v, 0, 9e6) : k[0] === 's' ? v !== null : isObj(v) && (k[0] !== 'r' || num(v.at, 0, 1e14) && (v.t === undefined || num(v.t, 0, 1e14)))
  && (k[0] !== 'v' || num(v.at, 1, 1e14)) && (k[0] !== 'd' || num(v.p, 0, 9e6));

const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''), random = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const HOUR = 36e5;

export class Vault extends DurableObject {
  /* a new six-digit code, good for 10 minutes and 5 tries; at most 4 an hour and 8 a day for one address */
  async code() {
    const kv = this.ctx.storage.kv, now = Date.now(), sent = (kv.get('sent') || []).filter(t => t > now - 24 * HOUR);
    if (sent.length >= 8 || sent.filter(t => t > now - HOUR).length >= 4) return { status: 429 };
    let n; do n = crypto.getRandomValues(new Uint32Array(1))[0]; while (n >= 4294000000);
    const code = String(n % 1e6).padStart(6, '0');
    kv.put('sent', [...sent, now]); kv.put('code', { code, until: now + 10 * 6e4, tries: 0 });
    if (kv.get('n') === undefined) await this.ctx.storage.setAlarm(now + 25 * HOUR);
    return { status: 200, code };
  }
  /* an address that was typed but never confirmed leaves nothing behind */
  async alarm() { if (this.ctx.storage.kv.get('n') === undefined) await this.ctx.storage.deleteAll(); }
  async enter(code) {
    const kv = this.ctx.storage.kv, sql = this.ctx.storage.sql, c = kv.get('code');
    if (!c || c.until < Date.now() || c.tries >= 5) return { status: 410 };
    if (c.code !== code) { kv.put('code', { ...c, tries: c.tries + 1 }); return { status: 403 }; }
    kv.delete('code');
    if (kv.get('n') === undefined) {
      sql.exec('CREATE TABLE items (k TEXT PRIMARY KEY, v TEXT NOT NULL, n INTEGER NOT NULL) WITHOUT ROWID');
      sql.exec('CREATE TABLE phones (t TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID');
      kv.put('n', 0); kv.put('count', 0);
    }
    const token = random(24);
    sql.exec('INSERT INTO phones (t, at) VALUES (?, ?)', await sha(token), Date.now());
    sql.exec('DELETE FROM phones WHERE t NOT IN (SELECT t FROM phones ORDER BY at DESC LIMIT 30)');
    return { status: 200, token };
  }
  async signedIn(token) {
    return this.ctx.storage.kv.get('n') !== undefined && this.ctx.storage.sql.exec('SELECT 1 FROM phones WHERE t = ?', await sha(token)).toArray().length > 0;
  }
  /* items: [[key, value, first?]]. Answers everything saved since the phone's last visit (seq), and what was kept instead of its own. */
  async sync({ token, seq, items }) {
    if (!await this.signedIn(token)) return { status: 401 };
    const kv = this.ctx.storage.kv, sql = this.ctx.storage.sql;
    let n = kv.get('n');
    if (!num(seq, 0, n)) seq = 0;
    let count = kv.get('count'); const was = count, next = n + 1, out = new Map(), took = new Set();
    for (const [k, v, first] of items) {
      const row = sql.exec('SELECT v FROM items WHERE k = ?', k).toArray()[0], s = JSON.stringify(v);
      if (row && (row.v === s || !newer[k[0]](JSON.parse(row.v), v, first))) { if (row.v !== s) out.set(k, row.v); continue; }
      if (!row && ++count > 30000) { count--; continue; }
      sql.exec('INSERT INTO items (k, v, n) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, n = excluded.n', k, s, next); took.add(k);
    }
    if (seq < n) for (const r of sql.exec('SELECT k, v FROM items WHERE n > ? AND n <= ?', seq, n)) if (!took.has(r.k)) out.set(r.k, r.v);
    if (took.size) { kv.put('n', n = next); if (count !== was) kv.put('count', count); }
    return { status: 200, body: `{"seq":${n},"items":[${[...out].map(([k, v]) => `[${JSON.stringify(k)},${v}]`).join(',')}]}` };
  }
  async leave(token) {
    if (await this.signedIn(token)) this.ctx.storage.sql.exec('DELETE FROM phones WHERE t = ?', await sha(token));
    return { status: 200 };
  }
  async wipe(token) {
    if (!await this.signedIn(token)) return { status: 401 };
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    return { status: 200 };
  }
}

export class Days extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS days (seq INTEGER PRIMARY KEY, day TEXT NOT NULL, id TEXT NOT NULL, e TEXT NOT NULL, UNIQUE (day, id))');
  }
  /* made once and never shown: without it nobody can test whether an address has an account */
  async pepper() { const kv = this.ctx.storage.kv; let p = kv.get('pepper'); if (!p) kv.put('pepper', p = random(32)); return p; }
  /* one count for everybody, so nobody can run up the email account; per visitor it is kept in memory only */
  async mayEmail(ip) {
    const kv = this.ctx.storage.kv, day = new Date().toISOString().slice(0, 10), e = kv.get('emails');
    if (this.day !== day) { this.day = day; this.ips = new Map(); }
    const c = e?.day === day ? e.c : 0, mine = this.ips.get(ip) || 0;
    if (mine >= 10) return 429; if (c >= DAILY_EMAILS) return 507;
    this.ips.set(ip, mine + 1); kv.put('emails', { day, c: c + 1 }); return 200;
  }
  /* the first result a player sends for a day stays */
  async sync({ since, put, email }) {
    const sql = this.ctx.storage.sql;
    for (const [day, id, e] of put) {
      if (sql.exec('SELECT 1 FROM days WHERE day = ? AND id = ?', day, id).toArray().length || sql.exec('SELECT count(*) AS c FROM days WHERE day = ?', day).one().c >= 3000) continue;
      sql.exec('INSERT INTO days (day, id, e) VALUES (?, ?, ?)', day, id, JSON.stringify(e));
    }
    const rows = sql.exec('SELECT seq, day, id, e FROM days WHERE seq > ? ORDER BY seq LIMIT 1000', since).toArray();
    /* words are only needed while a day is still being judged; after that its points are enough */
    const old = new Date(Date.now() - 23 * 864e5).toISOString().slice(0, 10);
    return { status: 200, body: JSON.stringify({ email, seq: rows.at(-1)?.seq ?? since, more: rows.length === 1000, items: rows.map(r => {
      const e = JSON.parse(r.e); if (r.day.replace(/^C?[LRS]?/, '') < old) { delete e.l; delete e.x; } return [r.day, r.id, e]; }) }) };
  }
}

/* C and a day: a catch-up, or an archive day (o). Only for adding up Rattle scores, so a name and the points are enough */
const FIRST_OLD = '2026-01-01', MOST = { '': 1500, L: 5, R: 18 },
  /* from this day (BUILD in index.html) the daily ladder has 6 words on Thursday and 7 on Friday */
  BUILD = '2027-01-07', ladderMost = date => date >= BUILD && { 4: 6, 5: 7 }[new Date(date + 'T12:00Z').getUTCDay()] || MOST.L;
function lateEntry([key, id, e]) {
  const day = key.slice(1), date = DAY.exec(day)?.[1], now = Date.now(), at = n => new Date(now + n * 864e5).toISOString().slice(0, 10), most = day[0] === 'L' ? ladderMost(date) : MOST[day === date ? '' : day[0]];
  if (!date || !ID.test(id) || !isObj(e) || typeof e.n !== 'string' || !e.n.trim() || !num(e.t, 1, now + 864e5) || !num(e.p, 0, most ?? -1)) return null;
  if (date > at(1) || date < (e.o ? FIRST_OLD : FIRST_DAY) || !e.o && date < at(-24)) return null;
  return [key, id, { n: e.n.trim().slice(0, 14), t: e.t, p: e.p, ...(e.o ? { o: 1 } : {}) }];
}
function dayEntry(x) {
  if (!Array.isArray(x)) return null;
  if (typeof x[0] === 'string' && x[0][0] === 'C') return lateEntry(x);
  const [day, id, e] = x, date = DAY.exec(day)?.[1], now = Date.now();
  if (!date || !ID.test(id) || !isObj(e) || typeof e.n !== 'string' || !e.n.trim() || !num(e.t, 1, now + 864e5) || !num(e.p, 0, 20000) || !num(e.c, 0, 1000)) return null;
  if (date < FIRST_DAY || date > new Date(now + 864e5).toISOString().slice(0, 10)) return null;
  const ruled = day === date && date >= CLASSIC;
  if (ruled && e.r !== RULES) return null;
  const words = typeof e.l === 'string' && e.l.length <= 3000 && /^[a-z ]*$/.test(e.l);
  if (words ? date < new Date(now - 24 * 864e5).toISOString().slice(0, 10) : date >= OLD_DAYS) return null;
  return [day, id, { n: e.n.trim().slice(0, 14), t: e.t, p: e.p, c: e.c, s: !!e.s, ...(num(e.m, 1, 9e6) ? { m: e.m } : {}), ...(words ? { l: e.l } : {}), ...(ruled ? { r: RULES } : {}),
    ...(words && Array.isArray(e.x) && e.x.length < 500 && e.x.every(y => num(y, 0, 9e6)) ? { x: e.x } : {}) }];
}

let pepper;
async function vaultOf(env, email) {
  pepper ??= await env.DAYS.get(env.DAYS.idFromName('all')).pepper();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(email)));
}
async function sendCode(env, to, code) {
  const c = code.slice(0, 3) + ' ' + code.slice(3);
  const r = await fetch(env.RESEND_URL || 'https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [to], subject: `Your Rattle code is ${code}`, text: `Your Rattle sign-in code is ${code}\n\nType it into Rattle in the next 10 minutes to get your scores.\n\nIf you didn't ask for this, you can ignore it. Nobody can sign in without the code.`,
      html: `<div style="font-family:sans-serif;font-size:16px;color:#2c1a0a"><p>Your Rattle sign-in code is</p><p style="font-size:32px;font-weight:bold;letter-spacing:2px">${c}</p><p>Type it into Rattle in the next 10 minutes to get your scores.</p><p style="color:#666">If you didn’t ask for this, you can ignore it. Nobody can sign in without the code.</p></div>` }) });
  if (!r.ok) console.error('email', r.status); // never the address
  return r.ok;
}

async function answer(req, env) {
  const path = new URL(req.url).pathname, no = status => ({ status }), ip = req.headers.get('CF-Connecting-IP') || 'x';
  if (req.method !== 'POST') return no(405);
  if (env.LIMIT && !(await env.LIMIT.limit({ key: ip })).success) return no(429);
  const text = await req.text(); if (text.length > 2e6) return no(413);
  let b; try { b = JSON.parse(text); } catch { return no(400); }
  if (!isObj(b)) return no(400);
  const days = env.DAYS.get(env.DAYS.idFromName('all')), vault = name => env.VAULT.get(env.VAULT.idFromName(name));
  if (path === '/api/days') {
    if (!Array.isArray(b.put) || b.put.length > 500) return no(400);
    return days.sync({ since: num(b.since, 0, 1e12) ? b.since : 0, put: b.put.map(dayEntry).filter(Boolean), email: !!env.RESEND_KEY });
  }
  if (path === '/api/email' || path === '/api/enter') {
    if (!env.RESEND_KEY) return no(503);
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    if (email.length > 200 || !EMAIL.test(email)) return no(400);
    const name = await vaultOf(env, email);
    if (path === '/api/enter') {
      if (typeof b.code !== 'string' || !/^\d{6}$/.test(b.code)) return no(403);
      const r = await vault(name).enter(b.code); return r.token ? { status: 200, body: JSON.stringify({ key: name + '.' + r.token }) } : r;
    }
    const may = await days.mayEmail(ip); if (may !== 200) return no(may);
    const r = await vault(name).code(); if (!r.code) return r;
    return no(await sendCode(env, email, r.code) ? 200 : 502);
  }
  const m = SESSION.exec(b.key); if (!m) return no(401);
  if (path === '/api/leave') return vault(m[1]).leave(m[2]);
  if (path === '/api/wipe') return vault(m[1]).wipe(m[2]);
  if (path !== '/api/save') return no(404);
  if (!Array.isArray(b.items) || b.items.length > 500) return no(400);
  return vault(m[1]).sync({ token: m[2], seq: b.seq, items: b.items.filter(x => Array.isArray(x) && typeof x[0] === 'string' && KEY.test(x[0]) && x[1] !== undefined && fits(x[0], x[1]) && JSON.stringify(x[1]).length <= 9000) });
}

/* the old address may use the daily leaderboards, but signing in only works on the game's own address */
const OLD = 'https://gikk34.github.io';
export default {
  async fetch(req, env) {
    const old = new URL(req.url).pathname === '/api/days' && req.headers.get('Origin') === OLD;
    const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(old ? { 'Access-Control-Allow-Origin': OLD, 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' } : {}) };
    if (req.method === 'OPTIONS') return new Response(null, { status: old ? 204 : 403, headers: h });
    let r; try { r = await answer(req, env); } catch (e) { console.error(e.message); r = { status: 503 }; }
    return new Response(r.body ?? '{}', { status: r.status, headers: h });
  },
};
