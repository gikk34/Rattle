# Rattle
Rattle Letter game


Find words in a tray of letter tiles, scored by letter value. Play together on separate phones, pass one phone around, or play solo.

- `index.html`: the whole game
- `tv.html`: rattlegame.com/tv, the short address for a TV or laptop; the TV screen itself is in `index.html`
- `words.txt`: the word list, based on the public domain ENABLE list
- `net.js`: passes encrypted messages between phones through free public MQTT relays
- `mqtt.min.js`: [MQTT.js](https://github.com/mqttjs/MQTT.js), MIT license
- `defs/`: short definitions from WordNet 3.1 and Webster's 1913 dictionary, see `defs/LICENSE.txt`
- `clues.json`: common words and their definitions, for Secret word
- `server/`: the online part. `board.js` is made from the marked parts of `index.html`; after changing those, run `node server/make-board.mjs`
- `stats.js`: anonymous play counts, sent as daily totals to stats.rattlegame.com; players can switch it off
- `manifest.webmanifest`, `icon-*.png`: let phones add the site to the home screen as an app
- `wrangler.jsonc`, `.assetsignore`: tell Cloudflare what to publish
- `build/make.mjs`: makes `dist/`, the published copy, with comments removed and names shortened. Cloudflare runs it on every push to main. Edit the files here, never `dist/`; list new site files in it
