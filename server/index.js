/* The online part of Rattle: it keeps players' scores and the daily leaderboards. Cloudflare serves the game's files
   itself and only sends /api/ here. Two kinds of storage, both Durable Objects with their own small database:
   Vault, one per email address that has signed in: that player's bests, rounds, daily results and settings, one row each.
   Days, one for everybody: every finished daily, the rankings, and the secret that scrambles email addresses.
   The address itself is never stored. A vault's name is a keyed hash of it, and only the email service sees the address,
   to deliver the sign-in code. Needs one secret, RESEND_KEY; without it signing in is off and the rest still works. */
import { DurableObject } from 'cloudflare:workers';
/* The unlock (class Paid, one for everybody): who may use the extras. Phones are 'p' and a hash of a random number only that
   phone knows, email accounts 'v' and the account's name. Table buys has one row for each payment or place on a friend code. */
import { load, unload, facts, scoreOf, same, RUDE, stepsOf, SURVIVAL } from './board.js';

const FROM = 'Rattle <hello@rattlegame.com>', DAILY_EMAILS = 90; // Resend's free plan stops at 100 a day
const EMAIL = /^[^\s@"<>(),;:\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/, SESSION = /^([0-9a-f]{64})\.([0-9a-f]{48})$/, DAY = /^[LRS]?(\d{4}-\d\d-\d\d)$/, ID = /^[0-9a-f]{12}$/;
const KEY = /^(b:best[A-Za-z0-9]{0,24}|r:[A-Z0-9-]{5,24}|d:[LRS]?\d{4}-\d\d-\d\d|v:[A-Za-z0-9-]{5,24}|s:(me|names|cfg|mute|pid)|[fw]:[0-9a-f]{12})$/;
const num = (x, lo, hi) => Number.isFinite(x) && x >= lo && x <= hi, isObj = o => !!o && typeof o === 'object' && !Array.isArray(o);
/* dailies from before online saving have no words left on the phones, so for the days before SPLIT, and only until OLD_DAYS, a bare score is accepted */
const OLD_DAYS = '2027-01-07', FIRST_DAY = '2026-12-27';
/* from this day the daily puzzle has new rules, and a result under them carries r (RULES). One from a page opened before the change doesn't, and isn't kept */
const CLASSIC = '2026-12-30', RULES = 3;

/* should b, just sent, replace the saved a? */
const newer = {
  b: (a, b) => b > a,
  r: (a, b) => (b.t || b.at) > (a.t || a.at),
  d: (a, b, first, k) => /^d:\d/.test(k) && !a.p !== !b.p ? !a.p : !!a.late && !b.late, // one try a day: the first result stays, except a zero on the puzzle
  v: (a, b) => b.at > a.at,
  f: (a, b) => b.at > a.at, // people played together with
  w: (a, b) => b.n > a.n, // how often one phone's player found each word
  s: (a, b, first) => !first, // a phone that has just joined takes over the saved settings
};
const fits = (k, v) => k[0] === 'b' ? num(v, 0, 9e6) : k[0] === 's' ? v !== null : isObj(v) && (k[0] !== 'r' || num(v.at, 0, 1e14) && (v.t === undefined || num(v.t, 0, 1e14)))
  && (k[0] !== 'v' && k[0] !== 'f' || num(v.at, 1, 1e14)) && (k[0] !== 'd' || num(v.p, 0, 9e6)) && (k[0] !== 'w' || num(v.n, 0, 1e9) && isObj(v.w));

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
      if (row && (row.v === s || !newer[k[0]](JSON.parse(row.v), v, first, k))) { if (row.v !== s) out.set(k, row.v); continue; }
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

/* ---------- rankings ----------
   Every finished daily is a row in days, as it was sent. The rankings are worked out from those rows as they come in:
   res: one line per player and day. v is what a day is won on; it is null for a catch-up or an archive day, which count toward
     the lifetime scores only.
   tot: one line per player for each track. k is '' the puzzle, L the daily ladder, R the Saturday challenge, S survival. lp and ln:
     lifetime points and days, where L takes in R. dp, dn, avg: the days played on the day itself.
   who: the name each player shows up under. Two Sams are Sam and Sam 2, numbered by who came first.
   fids: a player's second id, the one their phone shares with people they play together with. It can look someone up and nothing
     else, while the first one (pid) can also post, so that one never leaves the phone except to come here.
   A place is counted from a sorted list of numbers, kept as one value, so it costs the same with 10 players or 100,000. */
const SPLIT = '2026-12-30', ALL_MIN = { '': 5, L: 5, S: 5, R: 3 }, CROWD = 20, FULL = 200000, enc = new TextEncoder();
/* played on the day itself, before SPLIT. Catch-ups and archive days (C) always go by id */
const early = key => !/^[CF]/.test(key) && key.replace(/^[LRS]/, '') < SPLIT;
const kindOf = d => /^[LRS]/.test(d) ? d[0] : '', valOf = e => e.p - (e.m || 0) / 1e6, half = (p, o) => o ? Math.ceil(p / 2) : p;
/* names with a rude word in them, also when it is spelled with digits or dots, become Player */
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
export const nameOf = n => {
  const a = n.replace(/[\p{C}]/gu, '').trim().slice(0, 14).trim(), b = a.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, ''), c = b.replace(/[013457@$!]/g, x => LEET[x]);
  return !a || [b, c, c.replace(/(?<=\b\w)[ ._*-]+(?=\w\b)/g, '')].some(x => RUDE.test(x)) ? 'Player' : a;
};
const fidOf = async id => hex(await crypto.subtle.digest('SHA-256', enc.encode('rattle friend ' + id))).slice(0, 12);

export class Days extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS days (seq INTEGER PRIMARY KEY, day TEXT NOT NULL, id TEXT NOT NULL, e TEXT NOT NULL, UNIQUE (day, id))');
    this.lists = new Map(); this.facts = new Map(); this.fresh = new Map();
    if (ctx.storage.kv.get('ranked') !== 1) ctx.blockConcurrencyWhile(() => this.rebuild());
  }
  /* works all the rankings out again from the rows in days. Needed once, and while results from before SPLIT can still come in */
  async rebuild() {
    const { sql, kv } = this.ctx.storage, rows = sql.exec('SELECT day, id, e FROM days').toArray().map(r => ({ day: r.day, id: r.id, e: JSON.parse(r.e) })).sort((a, b) => a.e.t - b.e.t || (a.id < b.id ? -1 : 1));
    const fids = new Map(); for (const { id } of rows) if (!fids.has(id)) fids.set(id, await fidOf(id));
    this.ctx.storage.transactionSync(() => {
      for (const t of ['res', 'tot', 'who', 'fids', 'lists']) sql.exec('DROP TABLE IF EXISTS ' + t);
      sql.exec('CREATE TABLE res (day TEXT, line TEXT, v REAL, p INTEGER, c INTEGER, m INTEGER, PRIMARY KEY (day, line)) WITHOUT ROWID');
      sql.exec('CREATE INDEX res_v ON res (day, v) WHERE v IS NOT NULL');
      sql.exec('CREATE TABLE tot (k TEXT, line TEXT, lp INTEGER NOT NULL DEFAULT 0, ln INTEGER NOT NULL DEFAULT 0, dp INTEGER NOT NULL DEFAULT 0, dn INTEGER NOT NULL DEFAULT 0, avg REAL, PRIMARY KEY (k, line)) WITHOUT ROWID');
      sql.exec('CREATE INDEX tot_lp ON tot (k, lp) WHERE ln > 0'); sql.exec('CREATE INDEX tot_avg ON tot (k, avg) WHERE avg IS NOT NULL');
      sql.exec('CREATE TABLE who (line TEXT PRIMARY KEY, low TEXT NOT NULL, num INTEGER NOT NULL, n TEXT NOT NULL) WITHOUT ROWID'); sql.exec('CREATE INDEX who_low ON who (low, num)');
      sql.exec('CREATE TABLE fids (f TEXT PRIMARY KEY, line TEXT NOT NULL) WITHOUT ROWID'); sql.exec('CREATE TABLE lists (k TEXT PRIMARY KEY, v BLOB NOT NULL, n INTEGER NOT NULL) WITHOUT ROWID');
      this.lists.clear();
      /* Before SPLIT a player was a name. A phone carries on the line of the last name it had then. If several phones shared that line, that lasts only while they keep the name */
      const last = {}, ids = {}, old = early, low = e => e.n.toLowerCase();
      for (const { day, id, e } of rows) if (old(day) && low(e) !== 'player') { last[id] = low(e); (ids[low(e)] ??= []).includes(id) || ids[low(e)].push(id); }
      kv.put('alias', this.alias = { last, many: Object.keys(ids).filter(n => ids[n].length > 1) });
      const touched = new Set(); for (const { day, id, e } of rows) this.count(day, id, e, fids.get(id), touched);
      this.save(touched); kv.put('ranked', 1);
    });
  }
  lineOf(id, n, day = SPLIT) {
    const { last, many } = this.alias ??= this.ctx.storage.kv.get('alias'), low = n.toLowerCase(), k = last[id];
    return early(day) ? 'n:' + low : k && (!many.includes(k) || k === low) ? 'n:' + k : id;
  }
  /* sorted numbers, smallest first */
  list(k) {
    let l = this.lists.get(k);
    if (!l) {
      const r = this.ctx.storage.sql.exec('SELECT v, n FROM lists WHERE k = ?', k).toArray()[0];
      l = { v: r ? new Float64Array(r.v) : new Float64Array(0), n: r?.n || 0 };
      if (this.lists.size > 60) this.lists.clear();
      this.lists.set(k, l);
    }
    return l;
  }
  static under(v, x) { let a = 0, b = v.length; while (a < b) { const m = a + b >> 1; v[m] < x ? a = m + 1 : b = m; } return a; }
  static upTo(v, x) { let a = 0, b = v.length; while (a < b) { const m = a + b >> 1; v[m] <= x ? a = m + 1 : b = m; } return a; }
  swap(k, was, x, touched) {
    const l = this.list(k); let v = l.v;
    if (was === x) return;
    if (was !== null && was !== undefined) { const i = Days.under(v, was), o = new Float64Array(v.length - 1); o.set(v.subarray(0, i)); o.set(v.subarray(i + 1), i); v = o; }
    if (x !== null && x !== undefined) { const i = Days.upTo(v, x), o = new Float64Array(v.length + 1); o.set(v.subarray(0, i)); o[i] = x; o.set(v.subarray(i), i + 1); v = o; }
    l.v = v; touched.add(k); this.lists.set(k, l);
  }
  save(touched) { for (const k of touched) { const l = this.list(k); this.ctx.storage.sql.exec('INSERT INTO lists (k, v, n) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, n = excluded.n', k, l.v.slice().buffer, l.n); } }
  /* the number a name would get. Also steers clear of someone who typed "Sam 2" as their name */
  numFor(n) {
    if (n === 'Player') return 1;
    const sql = this.ctx.storage.sql, low = n.toLowerCase(), m = /^(.+) (\d{1,6})$/.exec(low);
    let i = (sql.exec('SELECT max(num) AS m FROM who WHERE low = ?', low).one().m || 0) + 1;
    if (i === 1 && m && +m[2] > 1 && sql.exec('SELECT 1 FROM who WHERE low = ? AND num = ?', m[1], +m[2]).toArray().length) i = 2;
    while (i > 1 && sql.exec('SELECT 1 FROM who WHERE low = ? AND num = 1', low + ' ' + i).toArray().length) i++;
    return i;
  }
  label(line) { const w = this.ctx.storage.sql.exec('SELECT n, num FROM who WHERE line = ?', line).toArray()[0]; return !w ? 'Player' : w.num > 1 ? w.n + ' ' + w.num : w.n; }
  /* what a phone says one of its past days is worth (key F and the day). Counts only for as much as it is above what the lifetime score has
     for that day. res keeps it under the same F key, so that no day's own leaderboard changes */
  raise(key, id, e, fid, touched) {
    const sql = this.ctx.storage.sql, day = key.slice(1), k = kindOf(day) === 'R' ? 'L' : kindOf(day), line = this.lineOf(id, nameOf(e.n)), get = d => sql.exec('SELECT p, m FROM res WHERE day = ? AND line = ?', d, line).toArray()[0];
    const had = get(day), f = get(key), was = Math.max(had?.p || 0, f?.p || 0), o = sql.exec('SELECT lp, ln FROM tot WHERE k = ? AND line = ?', k, line).toArray()[0];
    if (had?.m === -1 || e.p <= was || !sql.exec('SELECT 1 FROM who WHERE line = ?', line).toArray().length) return false;
    sql.exec('INSERT INTO res (day, line, v, p, c, m) VALUES (?, ?, NULL, ?, NULL, NULL) ON CONFLICT (day, line) DO UPDATE SET p = excluded.p', key, line, e.p);
    const lp = (o?.lp || 0) + e.p - was;
    sql.exec('INSERT INTO tot (k, line, lp, ln) VALUES (?, ?, ?, ?) ON CONFLICT (k, line) DO UPDATE SET lp = excluded.lp, ln = excluded.ln', k, line, lp, (o?.ln || 0) + (had || f ? 0 : 1));
    this.swap('l:' + k, o?.ln ? o.lp : null, lp, touched); return true;
  }
  /* adds one row of days to the rankings. e.n has been through nameOf, except for rows from before that */
  count(key, id, e, fid, touched) {
    if (key[0] === 'F') return this.raise(key, id, e, fid, touched);
    const sql = this.ctx.storage.sql, late = key[0] === 'C', day = late ? key.slice(1) : key, k = kindOf(day), n = nameOf(e.n), line = this.lineOf(id, n, key);
    const w = sql.exec('SELECT low, n FROM who WHERE line = ?', line).toArray()[0], low = n.toLowerCase();
    if (!w || w.low !== low) sql.exec('INSERT INTO who (line, low, num, n) VALUES (?, ?, ?, ?) ON CONFLICT (line) DO UPDATE SET low = excluded.low, num = excluded.num, n = excluded.n', line, low, this.numFor(n), n);
    else if (w.n !== n) sql.exec('UPDATE who SET n = ? WHERE line = ?', n, line);
    if (sql.exec('SELECT line FROM fids WHERE f = ?', fid).toArray()[0]?.line !== line) sql.exec('INSERT INTO fids (f, line) VALUES (?, ?) ON CONFLICT (f) DO UPDATE SET line = excluded.line', fid, line);
    const had = sql.exec('SELECT v, p, m FROM res WHERE day = ? AND line = ?', day, line).toArray()[0];
    /* A day counts once, except that a zero on the puzzle can be played again. A zero played again as a catch-up keeps its place on that
       day's own leaderboard and adds to the lifetime score; m -1 marks it, so that happens once */
    const own = !!had && had.v !== null, redo = !!had && !k && !had.p && e.p > 0 && had.m !== -1;
    if (had && (late || own) && !redo) return;
    const v = late ? null : valOf(e), pts = half(k === 'S' ? Math.min(e.p, 300) : k ? Math.min(e.p, stepsOf(day)) : e.p, e.o);
    if (late && own) sql.exec('UPDATE res SET m = -1 WHERE day = ? AND line = ?', day, line);
    else sql.exec('INSERT INTO res (day, line, v, p, c, m) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (day, line) DO UPDATE SET v = excluded.v, p = excluded.p, c = excluded.c, m = excluded.m', day, line, v, late ? pts : e.p, e.c ?? null, had && !k && had.p && !e.p ? -1 : e.m ?? null);
    if (!late) this.swap('d:' + day, own ? had.v : null, v, touched);
    const add = (k, lp, ln, dp, dn) => {
      const o = sql.exec('SELECT lp, ln, dp, dn, avg FROM tot WHERE k = ? AND line = ?', k, line).toArray()[0] || { lp: 0, ln: 0, dp: 0, dn: 0, avg: null };
      const t = { lp: o.lp + lp, ln: o.ln + ln, dp: o.dp + dp, dn: o.dn + dn }, avg = t.dn >= ALL_MIN[k] ? t.dp / t.dn : null;
      sql.exec('INSERT INTO tot (k, line, lp, ln, dp, dn, avg) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k, line) DO UPDATE SET lp = excluded.lp, ln = excluded.ln, dp = excluded.dp, dn = excluded.dn, avg = excluded.avg', k, line, t.lp, t.ln, t.dp, t.dn, avg);
      if (t.ln) this.swap('l:' + k, o.ln ? o.lp : null, t.lp, touched);
      this.swap('a:' + k, o.avg, avg, touched);
      if (dn && !o.dn) { this.list('a:' + k).n++; touched.add('a:' + k); }
    };
    const f = sql.exec('SELECT p FROM res WHERE day = ? AND line = ?', 'F' + day, line).toArray()[0], lp = had || f ? Math.max(0, pts - Math.max(had?.p || 0, f?.p || 0)) : pts, ln = had || f ? 0 : 1; // had: a catch-up was counted first, and now the day's own result has come in
    if (k === 'R') { add('L', lp, ln, 0, 0); if (!late) add('R', 0, 0, e.p, 1); }
    else add(k, lp, ln, late ? 0 : e.p, late || own ? 0 : 1);
  }
  /* the board and its words for a day, worked out once with the game's own code and then kept. null: can't be checked just now */
  async factsOf(day, may) {
    if (this.facts.has(day)) return this.facts.get(day);
    const kv = this.ctx.storage.kv, at = (day.replace(/^[LRS]/, '') < FIRST_DAY ? 'arch:' : day >= CLASSIC && day < 'L' ? 'f' + RULES + ':' : 'f:') + day, kept = kv.get(at);
    if (kept) { if (this.facts.size > 40) this.facts.clear(); this.facts.set(day, kept); return kept; }
    if (may.n-- <= 0) return undefined;
    try {
      const get = async p => { const r = await this.env.ASSETS.fetch('https://rattle/' + p); if (!r.ok) throw Error(p + ' ' + r.status); return r.text(); };
      if (!same(await get(''))) { console.error('server/board.js is older than index.html: run node server/make-board.mjs'); return null; }
      const [words, clues] = await Promise.all([get('words.txt'), get('clues.json')]);
      load(words, JSON.parse(clues)); let f; try { f = facts(day); } finally { unload(); }
      kv.put(at, f); this.facts.set(day, f); return f;
    } catch (e) { console.error('board', e.message); return null; }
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
  /* Takes in results, then answers with the rankings asked for. The first result a player sends for a day stays.
     put: [[key, e]], all this player's own. ask: [spec], where a spec is d:day, a:kind or l:kind, with a ! in front for the whole list
     and not just this player's place. know: the fids of people played together with, for the Played with side. */
  async board({ ip, id, name, put, ask, know, miss, fix }) {
    const { sql } = this.ctx.storage, may = { n: 3 }, no = [], later = [], good = [], now = new Date().toISOString().slice(0, 10);
    for (const [key, e] of put) {
      const { l, x, ...rest } = e, late = key[0] === 'C', day = late ? key.slice(1) : key;
      if (typeof l === 'string') {
        const f = await this.factsOf(day, may);
        if (f === undefined) { later.push(key); continue; }
        if (f) {
          const r = scoreOf(day, f, l.split(' ').filter(Boolean), e.m, x);
          if (!r) { no.push(key); continue; }
          if (late) rest.p = r.p; else { delete rest.m; Object.assign(rest, r); }
        }
      } else if (late && (e.o || day.replace(/^[LRS]/, '') >= SPLIT || Date.now() >= Date.parse(OLD_DAYS))) { no.push(key); continue; }
      good.push([key, late ? rest : { ...rest, ...(typeof l === 'string' ? { l } : {}), ...(x ? { x } : {}) }]);
    }
    const fid = good.length ? await fidOf(id) : '', touched = new Set(); let old = false;
    this.ctx.storage.transactionSync(() => {
      for (const [key, e] of good) {
        const had = sql.exec('SELECT e FROM days WHERE day = ? AND id = ?', key, id).toArray()[0];
        if (had) { // the first result stays, except a zero on the puzzle: that one can be played again
          if (!/^C?\d/.test(key) || !e.p || JSON.parse(had.e).p) continue;
          e.n = nameOf(e.n); sql.exec('UPDATE days SET e = ? WHERE day = ? AND id = ?', JSON.stringify(e), key, id);
          if (early(key)) old = true; else this.count(key, id, e, fid, touched);
          continue;
        }
        /* a crowd of made-up players from one address: 60 new ones a day is more than any household or classroom needs */
        if (this.on !== now) { this.on = now; this.fresh = new Map(); }
        if (!sql.exec('SELECT 1 FROM fids WHERE f = ?', fid).toArray().length) { const c = this.fresh.get(ip) || 0; if (c >= 60) { later.push(key); continue; } this.fresh.set(ip, c + 1); }
        if (key[0] !== 'C' && this.list('d:' + key).v.length >= FULL) { no.push(key); continue; }
        e.n = nameOf(e.n);
        sql.exec('INSERT INTO days (day, id, e) VALUES (?, ?, ?)', key, id, JSON.stringify(e));
        if (early(key)) old = true; else this.count(key, id, e, fid, touched);
      }
      this.save(touched);
    });
    if (old) await this.ctx.blockConcurrencyWhile(() => this.rebuild());
    if (fix.length && name.trim() && Date.now() < Date.parse(OLD_DAYS)) {
      const f = await fidOf(id), moved = new Set();
      this.ctx.storage.transactionSync(() => {
        if (!sql.exec('SELECT 1 FROM fids WHERE f = ?', f).toArray().length) return; // only for someone who is on the leaderboards already
        for (const [day, p] of fix) {
          const key = 'F' + day, e = { n: nameOf(name), t: Date.now(), p };
          if (sql.exec('SELECT 1 FROM days WHERE day = ? AND id = ?', key, id).toArray().length) continue;
          if (this.raise(key, id, e, f, moved)) sql.exec('INSERT INTO days (day, id, e) VALUES (?, ?, ?)', key, id, JSON.stringify(e));
        }
        this.save(moved);
      });
    }
    /* what this same player has already played in another copy of Rattle. Only the player's own id, which is never shown to anyone, can ask */
    const mine = miss.map(key => [key, sql.exec('SELECT e FROM days WHERE day = ? AND id = ?', key, id).toArray()[0]]).filter(x => x[1]).map(([key, x]) => [key, JSON.parse(x.e)]);
    const n = nameOf(name || ''), line = this.lineOf(id, n), w = name ? sql.exec('SELECT low, num FROM who WHERE line = ?', line).toArray()[0] : 0;
    const as = !name ? '' : n === 'Player' ? n : (num => num > 1 ? n + ' ' + num : n)(w && w.low === n.toLowerCase() ? w.num : this.numFor(n));
    const lines = know.length ? [...new Set(know.map(f => sql.exec('SELECT line FROM fids WHERE f = ?', f).toArray()[0]?.line).filter(x => x && x !== line))] : [];
    return { status: 200, body: JSON.stringify({ no, later, as, mine, boards: Object.fromEntries(ask.map(a => [a, this.view(a.replace('!', ''), a[0] === '!', line, lines)])) }) };
  }
  view(spec, full, line, lines) {
    const sql = this.ctx.storage.sql, t = spec[0], k = spec.slice(2), L = this.list(spec), below = v => Days.under(L.v, v), place = v => 1 + L.v.length - Days.upTo(L.v, v);
    const COL = { d: 'v', a: 'avg', l: 'lp' }[t], FROM = t === 'd' ? 'res WHERE day = ? AND v IS NOT NULL' : t === 'a' ? 'tot WHERE k = ? AND avg IS NOT NULL' : 'tot WHERE k = ? AND ln > 0', WHAT = t === 'd' ? 'line, v, p, c, m' : 'line, lp, ln, dp, dn, avg AS v';
    const get = (rest, ...a) => sql.exec(`SELECT ${WHAT} FROM ${FROM} ${rest}`, k, ...a).toArray();
    /* All days: with a crowd only those who have played enough days are ranked. Before that, everyone is */
    const small = t === 'a' && L.n < CROWD, all = small ? sql.exec('SELECT line, lp, ln, dp, dn, dp * 1.0 / dn AS v FROM tot WHERE k = ? AND dn > 0', k).toArray().sort((a, b) => b.v - a.v) : null;
    const v = r => t === 'l' ? r.lp : r.v, n = small ? all.length : L.v.length, at = r => small ? 1 + all.filter(x => x.v > r.v).length : place(v(r));
    const out = r => ({ at: at(r), n: this.label(r.line), ...(r.line === line ? { me: 1 } : {}), ...(t === 'd' ? { p: r.p, c: r.c, ...(r.m > 0 ? { m: r.m } : {}) } : t === 'a' ? { v: r.v, d: r.dn } : { p: r.lp, d: r.ln }) });
    const mine = small ? all.find(x => x.line === line) : get('AND line = ?', line)[0], o = { n };
    if (mine) o.me = { ...out(mine), below: small ? all.filter(x => x.v < mine.v).length : below(v(mine)) };
    else if (t === 'a' && !small) { const r = sql.exec('SELECT dn FROM tot WHERE k = ? AND line = ?', k, line).toArray()[0]; o.need = Math.max(1, ALL_MIN[k] - (r?.dn || 0)); }
    if (!full) return o;
    const top = small ? all.slice(0, CROWD) : get(`ORDER BY ${COL} DESC LIMIT ?`, n < CROWD ? CROWD : 10);
    o.top = top.map(out);
    if (mine && !top.some(r => r.line === line)) {
      const near = [...get(`AND ${COL} > ? ORDER BY ${COL} LIMIT 1`, v(mine)), mine, ...get(`AND ${COL} < ? ORDER BY ${COL} DESC LIMIT 1`, v(mine))];
      o.near = near.filter(r => !top.some(x => x.line === r.line)).map(out);
    }
    if (lines.length) {
      /* among people played together with, everyone counts, however few days they have */
      const one = t === 'd' ? 'SELECT line, v, p, c, m FROM res WHERE day = ? AND line = ? AND v IS NOT NULL' : `SELECT line, lp, ln, dp, dn, dp * 1.0 / max(dn, 1) AS v FROM tot WHERE k = ? AND line = ? AND ${t === 'a' ? 'dn' : 'ln'} > 0`;
      const rows = [line, ...lines].flatMap(x => sql.exec(one, k, x).toArray()).sort((a, b) => v(b) - v(a));
      o.known = rows.map(r => ({ ...out(r), at: 1 + rows.filter(x => v(x) > v(r)).length })); o.idle = lines.length - rows.filter(r => r.line !== line).length;
    }
    return o;
  }
}

/* C and a day: a catch-up, or an archive day (o). Only for adding up Rattle scores, so a name and the points are enough */
const FIRST_OLD = '2026-01-01', MOST = { '': 1500, L: 5, R: 18, S: 300 },
  /* from this day (BUILD in index.html) the daily ladder has 6 words on Thursday and 7 on Friday */
  BUILD = '2026-12-31', ladderMost = date => date >= BUILD && { 4: 6, 5: 7 }[new Date(date + 'T12:00Z').getUTCDay()] || MOST.L;
/* daily survival is taken only from its first day on, and always with when each word was found */
const open = day => !!SURVIVAL && day.slice(1) >= SURVIVAL, timed = e => typeof e.l === 'string' && Array.isArray(e.x) && e.x.length < 500 && e.x.every(y => num(y, 1, 9e6));
function lateEntry([key, id, e]) {
  const words = typeof e?.l === 'string' && e.l.length <= 3000 && /^[a-z ]*$/.test(e.l), day = key.slice(1), date = DAY.exec(day)?.[1], now = Date.now(), at = n => new Date(now + n * 864e5).toISOString().slice(0, 10), most = day[0] === 'L' ? ladderMost(date) : MOST[day === date ? '' : day[0]];
  if (!date || !ID.test(id) || !isObj(e) || typeof e.n !== 'string' || !e.n.trim() || !num(e.t, 1, now + 864e5) || !num(e.p, 0, most ?? -1)) return null;
  if (day[0] === 'S' && (e.o || !timed(e) || !open(day))) return null;
  if (date > at(1) || date < (e.o ? FIRST_OLD : FIRST_DAY) || !e.o && date < at(-24)) return null;
  return [key, id, { n: e.n.trim().slice(0, 14), t: e.t, p: e.p, ...(num(e.m, 1, 9e6) ? { m: e.m } : {}), ...(words ? { l: e.l } : {}), ...(day[0] === 'S' ? { x: e.x } : {}), ...(e.o ? { o: 1 } : {}) }];
}
const PHONES = 10, MAILS = 3; // how many of each one payment opens, so that a payment can't be passed around. A place on a friend code opens one account
/* Codes that open the unlock for free. Only a hash of each is here, because anyone can read this file; Nick has the code itself.
   max: how many people. open: false turns a code off for anyone new, and those who used it keep the unlock. Never reuse a name */
const CODES = { friends1: { hash: '294570f87aba71f155fa3fe3ab876dbb1b91790ff6989ab05a201c6540bebe9c', max: 25, open: true } };
const codeOf = async c => { const h = typeof c === 'string' && c.length < 60 ? await sha('rattle friend code ' + c.toUpperCase().replace(/[^A-Z0-9]/g, '')) : ''; return Object.keys(CODES).find(k => CODES[k].hash === h); };
export class Paid extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS buys (pay TEXT PRIMARY KEY, at INTEGER NOT NULL, off INTEGER NOT NULL) WITHOUT ROWID');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS uses (n INTEGER PRIMARY KEY, pay TEXT NOT NULL, who TEXT NOT NULL, UNIQUE (pay, who))');
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS uses_who ON uses (who)');
  }
  bought(pay, who) {
    this.ctx.storage.sql.exec('INSERT INTO buys (pay, at, off) VALUES (?, ?, 0) ON CONFLICT (pay) DO NOTHING', pay, Date.now());
    this.open(pay, who);
  }
  open(pay, who) {
    const sql = this.ctx.storage.sql;
    for (const w of who) {
      if (w[0] === 'v' && sql.exec("SELECT count(*) AS c FROM uses WHERE pay = ? AND who LIKE 'v%'", pay).one().c >= (pay.startsWith('code:') ? 1 : MAILS)) continue;
      sql.exec('INSERT INTO uses (pay, who) VALUES (?, ?) ON CONFLICT (pay, who) DO NOTHING', pay, w);
    }
    /* the newest phones stay */
    sql.exec("DELETE FROM uses WHERE pay = ? AND who LIKE 'p%' AND n NOT IN (SELECT n FROM uses WHERE pay = ? AND who LIKE 'p%' ORDER BY n DESC LIMIT ?)", pay, pay, PHONES);
  }
  /* is there a payment or a code that stands for this phone or account? Then both may use it from now on */
  check(who) {
    for (const w of who) {
      const r = this.ctx.storage.sql.exec('SELECT b.pay FROM uses u JOIN buys b ON b.pay = u.pay WHERE u.who = ? AND b.off = 0 LIMIT 1', w).toArray()[0];
      if (r) { this.open(r.pay, who); return true; }
    }
    return false;
  }
  places(code) { return this.ctx.storage.sql.exec('SELECT count(*) AS c FROM buys WHERE pay LIKE ?', 'code:' + code + ':%').one().c; }
  /* A place on a friend code, kept like a payment. Nothing here waits, so two people can't both take the last one. Someone who
     has the unlock already, on this phone or with this account, doesn't use up another */
  claim(code, max, open, who) {
    if (this.check(who)) return 'on';
    if (!open) return 'off';
    const n = this.places(code); if (n >= max) return 'full';
    this.bought(`code:${code}:${n + 1}`, who); return 'on';
  }
}


function dayEntry(x) {
  if (!Array.isArray(x)) return null;
  if (typeof x[0] === 'string' && x[0][0] === 'C') return lateEntry(x);
  const [day, id, e] = x, date = DAY.exec(day)?.[1], now = Date.now();
  if (!date || !ID.test(id) || !isObj(e) || typeof e.n !== 'string' || !e.n.trim() || !num(e.t, 1, now + 864e5) || !num(e.p, 0, 20000) || !num(e.c, 0, 1000)) return null;
  if (date < FIRST_DAY || date > new Date(now + 864e5).toISOString().slice(0, 10)) return null;
  if (day[0] === 'S' && (!timed(e) || !open(day))) return null;
  const ruled = day === date && date >= CLASSIC;
  if (ruled && e.r !== RULES) return null;
  const words = typeof e.l === 'string' && e.l.length <= 3000 && /^[a-z ]*$/.test(e.l);
  if (words ? date < new Date(now - 24 * 864e5).toISOString().slice(0, 10) : date >= SPLIT || now >= Date.parse(OLD_DAYS)) return null;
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
    /* what pages from before the crowd rankings ask. They get no rows any more: a reload brings the new page */
    return { status: 200, body: JSON.stringify({ email: !!env.RESEND_KEY, seq: num(b.since, 0, 1e12) ? b.since : 0, more: false, items: [] }) };
  }
  if (path === '/api/board') {
    const list = (x, most, ok) => Array.isArray(x) ? x.slice(0, most).filter(ok) : [];
    if (!ID.test(b.id)) return no(400);
    const put = list(b.put, 30, x => Array.isArray(x)).map(([key, e]) => [key, dayEntry([key, b.id, e])]), bad = put.filter(x => !x[1] && typeof x[0] === 'string').map(x => x[0].slice(0, 12));
    const r = await days.board({ ip, id: b.id, name: typeof b.name === 'string' ? b.name.slice(0, 40) : '', put: put.filter(x => x[1]).map(([, [key, , e]]) => [key, e]),
      ask: list(b.ask, 8, a => typeof a === 'string' && /^!?(d:[LRS]?\d{4}-\d\d-\d\d|[al]:[LRS]?)$/.test(a)), know: list(b.know, 100, f => ID.test(f)),
      fix: list(b.fix, 400, x => { const day = Array.isArray(x) && typeof x[0] === 'string' && DAY.exec(x[0]), k = day && x[0] !== day[1] ? x[0][0] : ''; return !!day && k !== 'S' && day[1] >= FIRST_OLD && day[1] <= new Date().toISOString().slice(0, 10) && Number.isInteger(x[1]) && num(x[1], 1, k === 'L' ? ladderMost(day[1]) : MOST[k]); }),
      miss: list(b.miss, 24, k => typeof k === 'string' && /^C?[LRS]?\d{4}-\d\d-\d\d$/.test(k)) });
    return { status: 200, body: `{"email":${!!env.RESEND_KEY},"bad":${JSON.stringify(bad)},${r.body.slice(1)}` };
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
  const paid = env.PAID.get(env.PAID.idFromName('all'));
  if (path === '/api/code') {
    const c = await codeOf(b.code); if (!c) return no(403);
    return { status: 200, body: JSON.stringify({ is: !CODES[c].open ? 'off' : await paid.places(c) >= CODES[c].max ? 'full' : 'ok' }) };
  }
  if (path === '/api/unlock') {
    if (typeof b.phone !== 'string' || !/^[0-9a-f]{48}$/.test(b.phone)) return no(400);
    const s = SESSION.exec(b.key), who = ['p' + await sha(b.phone)], mail = !!s && await vault(s[1]).signedIn(s[2]);
    if (mail) who.push('v' + s[1]);
    if (b.code === undefined) return { status: 200, body: JSON.stringify({ on: await paid.check(who) }) };
    const c = await codeOf(b.code); if (!c) return no(403); if (!mail) return no(401);
    const is = await paid.claim(c, CODES[c].max, CODES[c].open, who);
    return { status: 200, body: JSON.stringify({ on: is === 'on', is }) };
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
    /* a TV's keyboard may type rattlegame.com/TV; /tv itself is the file tv.html and never gets here */
    const u = new URL(req.url); if (req.method === 'GET' && u.pathname !== '/tv' && /^\/tv\/?$/i.test(u.pathname)) return Response.redirect(u.origin + '/tv', 302);
    const old = /^\/api\/(days|board)$/.test(new URL(req.url).pathname) && req.headers.get('Origin') === OLD;
    const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(old ? { 'Access-Control-Allow-Origin': OLD, 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' } : {}) };
    if (req.method === 'OPTIONS') return new Response(null, { status: old ? 204 : 403, headers: h });
    let r; try { r = await answer(req, env); } catch (e) { console.error(e.message); r = { status: 503 }; }
    return new Response(r.body ?? '{}', { status: r.status, headers: h });
  },
};
