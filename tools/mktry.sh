set -e
cd /home/user/work; rm -rf g counter/public; mkdir -p g; cp -r ../src0/* g/; python3 patch.py ../src0/index.html g/index.html
python3 ../rw/build.py g/index.html counter/public/try; cp stats.js counter/public/try/; cp ../rattle/mqtt-LICENSE.md counter/public/try/
python3 - <<'P'
import re,pathlib
d=pathlib.Path('counter/public/try');f=d/'index.html';s=f.read_text()
a='<script src="net.js"></script>';assert s.count(a)==1
s=s.replace(a,a+'\n<script>window.RATTLE_COUNT_URL="/count";window.RATTLE_COUNT_TEST=true</script><script src="stats.js"></script>').replace('<title>Rattle</title>','<title>Rattle test copy</title><meta name="robots" content="noindex">').replace('<h1>Rattle</h1><p>Swipe','<h1>Rattle test</h1><p>Swipe')
assert 'Rattle test</h1>' in s;f.write_text(s)
n=d/'net.js';t=n.read_text();assert t.count("'rattle-words/'")==2;n.write_text(t.replace("'rattle-words/'","'rattle-try/'"))
P
