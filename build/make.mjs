/* Makes dist/, the copy of the site that players get: the same game with its comments taken out and its names shortened, so it is
   hard to read or copy. Always edit the files in the main folder, never dist/. Cloudflare runs this by itself on every publish
   (see "build" in wrangler.jsonc), and if it fails, the live site stays as it was.
     node build/make.mjs [site folder] [output folder] */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';

const here = fileURLToPath(new URL('.', import.meta.url));
const src = resolve(process.argv[2] || join(here, '..')), out = resolve(process.argv[3] || join(src, 'dist'));
if (!existsSync(join(here, 'node_modules/esbuild'))) execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: here, stdio: 'inherit' });
const { transformSync } = await import('esbuild');

/* the server's copy of the scoring code is made again each time, so it always matches the game it is published with */
execFileSync(process.execPath, [join(src, 'server/make-board.mjs')], { stdio: 'inherit' });
const made = /export const MADE = "(\w+)"/.exec(readFileSync(join(src, 'server/board.js'), 'utf8'))[1];

const js = (code, target = 'esnext') => transformSync(code, { loader: 'js', minify: true, target, charset: 'utf8', legalComments: 'none' }).code.trim();
const css = code => transformSync(code, { loader: 'css', minify: true, charset: 'utf8', legalComments: 'none' }).code.trim();
/* scripts and styles are shortened, and comments between them dropped. Scripts with a src are left alone */
const page = (html, target) => html.split(/(<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>)/).map(part =>
  part.startsWith('<script>') ? '<script>' + js(part.slice(8, -9), target) + '</script>'
  : part.startsWith('<style>') ? '<style>' + css(part.slice(7, -8)) + '</style>'
  : part.replace(/<!--[\s\S]*?-->/g, '')).join('');

const read = f => readFileSync(join(src, f), 'utf8');
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
/* the note at the end is how the server knows that its scoring code and this page belong together (same() in board.js) */
writeFileSync(join(out, 'index.html'), page(read('index.html')).trimEnd() + `\n<!--${made}-->\n`);
writeFileSync(join(out, 'tv.html'), page(read('tv.html'), 'es5')); // stays in old JavaScript, for old TVs
for (const f of ['net.js', 'stats.js']) writeFileSync(join(out, f), js(read(f)));
/* everything the site serves is named here, so a new file must be added to be published */
for (const f of ['words.txt', 'clues.json', 'hard.json', 'more.json', 'defs', 'mqtt.min.js', 'mqtt-LICENSE.md', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png', 'preview.png', 'preview-2.png']) cpSync(join(src, f), join(out, f), { recursive: true });
console.log('made', out, 'for', made);
