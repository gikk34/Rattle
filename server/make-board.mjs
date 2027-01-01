/* The server checks every daily score against that day's board, with the same code the game uses. This copies that code, the
   parts of index.html between the server marks, into server/board.js. Run it after any change to those parts:
     node server/make-board.mjs
   If someone forgets, the server notices that its copy is old and stops checking words until this is run; scores still count. */
import { readFileSync, writeFileSync } from 'node:fs';
const here = new URL('.', import.meta.url), html = readFileSync(new URL('../index.html', here), 'utf8');
const parts = [...html.matchAll(/\/\*<server>\*\/\n([\s\S]*?)\/\*<\/server>\*\//g)].map(m => m[1]);
if (parts.length !== 3) throw Error('expected 3 marked parts, found ' + parts.length);
writeFileSync(new URL('board.js', here), `/* Made by make-board.mjs from index.html. Don't edit it here. */
/* eslint-disable */
const store = { get: (k, d) => d, set() {} }, dateOf = d => d.slice(kindOf(d).length);
${parts.join('\n')}
const text = parts => parts.join('\\n');
export const MADE = ${JSON.stringify(sum(parts.join('\n')))};
export function sum(s) { let a = 5381, b = 52711; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = a * 33 ^ c; b = b * 31 ^ c; } return (a >>> 0).toString(36) + (b >>> 0).toString(36); }
/* is the game that is live the one this copy was made from? The published page carries MADE in a note, put there by build/make.mjs */
export const same = html => html.includes('<!--' + MADE + '-->') || sum(text([...html.matchAll(/\\/\\*<server>\\*\\/\\n([\\s\\S]*?)\\/\\*<\\/server>\\*\\//g)].map(m => m[1]))) === MADE;
export function load(words, clues) { CLUES = clues; WORDS = words.trim().split(/\\s+/); MASK = Int32Array.from(WORDS, maskOf); LIST7 = CW = null; }
export function unload() { WORDS = []; MASK = null; CLUES = {}; LIST7 = CW = null; cache.clear(); }
/* everything needed to score a day, small enough to keep */
export function facts(day) {
  const b = board(daySeed(day), cfgFor(day));
  return { all: [...b.all].map(([w, x]) => [w, x.pts]), secret: b.secret, sp: b.sp, ladder: b.ladder, ms: b.ms, run: b.run ? b.run.map(x => ({ ladder: x.ladder })) : undefined, up: b.up };
}
/* what a word list is worth: {p, c, s, m}, or null if nobody could play that fast */
export function scoreOf(day, f, words, m, x) {
  const c = cfgFor(day), b = { ...f, all: new Map(f.all.map(([w, pts]) => [w, { pts }])) };
  /* survival: words in the order they were found, and not faster than two a second */
  if (kindOf(day) === 'S' && (!Array.isArray(x) || x.length !== words.length || x.some((t, i) => i && t < x[i - 1]) || words.length && x.at(-1) < words.length * 500)) return null;
  const r = judge(b, [{ id: 'x', name: 'x', words, t: kindOf(day) === 'S' ? x : words.map(() => m) }], c)[0];
  if (b.ladder ? r.pts && r.ms < r.pts * 700 : !isSud(c) && r.ws.length > c.secs) return null;
  return { p: r.pts, c: r.ws.length, s: r.extra.length > 0, ...(r.ms ? { m: r.ms } : {}) };
}
export { RUDE, stepsOf, SURVIVAL };
`);
function sum(s) { let a = 5381, b = 52711; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = a * 33 ^ c; b = b * 31 ^ c; } return (a >>> 0).toString(36) + (b >>> 0).toString(36); }
