"""Adds the counting hooks to the game's source: python3 patch.py <source index.html> <out>. Fails if the game has changed under a hook."""
import sys,pathlib
s=pathlib.Path(sys.argv[1]).read_text()
def r(a,b):
    global s
    assert s.count(a)==1,(s.count(a),a); s=s.replace(a,b)
r("const WEB=!!window.RattleNet;","""const WEB=!!window.RattleNet;
/* anonymous counts, website only (stats.js). A fault there must never stop a game */
const tally=(f,...a)=>{try{window.RattleTally?.[f](...a)}catch(e){console.warn('count',e)}};""")
r("let P=null,lock=null;","""let P=null,lock=null;
/* what the counts say about a game: mode, game, size, seconds, extras, players */
const info=(m,c,n=0)=>['s',m,isRun(c)?'run':isSud(c)?'sudden':c.ladder?'ladder':'hunt',isRun(c)?0:c.size,c.ladder?0:c.secs,c.ladder?'':(tilesOn(c)?c.tl>1?'B':'b':'')+(longOn(c)?'l':'')+(c.secret?'s':'')+(c.steal?'e':''),n].join('|');
if(window.RattleTally)window.RattleTally.progress=()=>{if(!P)return null;const f=Math.max(0,Math.min(1,P.run?P.words.length/RUNSTEPS:1-(P.end-Date.now())/(P.secs*1000)));return G?.mode==='pass'?(G.turn+f)/G.players.length:f};""")
r("wireTop(()=>{P=null;o.leave()})","wireTop(()=>{tally('mark');P=null;o.leave()})")
r("function home(){G=null;LV.leave();","function home(){tally('leave');G=null;LV.leave();")
r("const p=G.players[G.turn];if(!p.words.length)p.t=[];play({","const p=G.players[G.turn];if(!p.words.length)p.t=[];if(!G.turn||G.mode==='solo'){const m=G.rival?'chal':G.mode;tally('begin',G.seed,m,G.rival?'cs':info(m,G.cfg,G.mode==='pass'?G.players.length:0))}play({")
r("else{finishLocal();results()}","else{tally('end');finishLocal();results()}")
r("play({b,secs:c.secs,sudden:isSud(c),end:b.run?","{const m=u.late?'late':k==='L'?'dayl':k==='R'?'sat':'day';if(k!=='S')tally('begin',day,m,'s|'+m)}\n play({b,secs:c.secs,sudden:isSud(c),end:b.run?")
r("done=()=>{stopped=true;","done=()=>{tally('end');stopped=true;")
r("play({b:board(h.seed,h.cfg),secs:h.cfg.secs,sudden:sud,","tally('begin',h.seed,'live',null);play({b:board(h.seed,h.cfg),secs:h.cfg.secs,sudden:sud,")
r("done(){const all=board(h.seed,h.cfg).all;","done(){tally('end',false);const all=board(h.seed,h.cfg).all;")
r("const seed=mkSeed();board(seed,c);this.pub(","const seed=mkSeed();board(seed,c);tally('send',info('live',c,this.peers().length));this.pub(")
r("delete res.left;this.pub(res);","delete res.left;tally('send','f|live');this.pub(res);")
r("if(!v)return false;history.replaceState(null,'',location.pathname);LV.leave();","if(!v)return false;tally('send','link');history.replaceState(null,'',location.pathname);LV.leave();")
r("function handoff(){const p=G.players[G.turn];","function handoff(){const p=G.players[G.turn];tally('mark',G.turn/G.players.length);")
r("if(e)e.onclick=async()=>{const text=brag(o);","if(e)e.onclick=async()=>{tally('send','share');const text=brag(o);")
r("settle();LB.connect();DAY.open();home();","tally('open');settle();LB.connect();DAY.open();home();")
r("${WEB&&!(navigator.standalone||matchMedia(","${window.RattleTally?`<details id=\"counts\"><summary>What Rattle counts</summary><p>Rattle counts how it’s played, like which modes people pick and whether a phone has visited before. We keep only totals, never your name, words, location or anything that identifies you.</p><p>Separately, names and words from Play together and the daily games pass through public message services so other players can see your results.</p><button class=\"check\" id=\"tally\" role=\"checkbox\" aria-checked=\"${!window.RattleTally.off}\"><i></i><span>Count my games</span></button></details>`:''}${WEB&&!(navigator.standalone||matchMedia(")
r("$('#live').onclick=()=>liveHome();if($('#duo'))","if($('#tally'))$('#tally').onclick=e=>{const t=window.RattleTally;t.off=!t.off;e.currentTarget.setAttribute('aria-checked',!t.off)};$('#live').onclick=()=>liveHome();if($('#duo'))")
pathlib.Path(sys.argv[2]).write_text(s)
