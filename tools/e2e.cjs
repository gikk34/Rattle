const {chromium}=require('playwright-core'),fs=require('fs'),http=require('http'),ws=require('ws'),aedes=require('aedes')();
const B='http://localhost:8799';const {Duplex}=require('stream');
const srv=http.createServer().listen(9911);new ws.Server({server:srv,handleProtocols:()=>'mqtt'}).on('connection',c=>aedes.handle(ws.createWebSocketStream(c)));
let ok=0,bad=0;const T=(n,c,x='')=>{c?ok++:bad++;console.log(c?'ok  ':'FAIL',n,c?'':x)};
(async()=>{const br=await chromium.launch({executablePath:'/usr/bin/google-chrome'});
const net=fs.readFileSync('../counter/public/try/net.js','utf8').replace(/const RELAYS = \[.*?\];/,"const RELAYS = ['ws://localhost:9911/mqtt'];");
const errs=[];
async function phone(o={}){const c=await br.newContext({viewport:{width:390,height:844},...o});await c.route('**/net.js*',r=>r.fulfill({contentType:'text/javascript',body:net}));const p=await c.newPage();p.sent=[];p.on('request',r=>{if(r.url().endsWith('/count')){const b=r.postDataJSON?JSON.parse(r.postData()):0;p.sent.push(...b.events);p.last=b}});p.on('response',r=>{if(r.url().endsWith('/count')&&r.status()!==204)errs.push(r.status()+r.request().postData())});p.on('pageerror',e=>errs.push(e.message));p.on('console',m=>{if(m.text().startsWith('count'))errs.push(m.text())});await p.goto(B+'/try/');await p.waitForSelector('#solo');return p}
const w=ms=>new Promise(r=>setTimeout(r,ms));
const p=await phone();await w(300);T('first visit',p.sent.join()==='v|new',p.sent.join());
await p.reload();await p.waitForSelector('#solo');await w(300);T('same day not recounted',p.sent.length===1,p.sent.join());
// solo quit
await p.click('#solo');await p.click('#go');await w(500);T('solo start',/^s\|solo\|hunt\|4\|120\|b\|0$/.test(p.sent.at(-1)),p.sent.at(-1));
await p.click('#back');await w(300);T('solo quit early',p.sent.at(-1)==='q|solo|e',p.sent.at(-1));
// solo finish with fake clock jump
const skip=async(q,ms)=>q.evaluate(m=>{const r=Date.now.bind(Date),o=window.__o||0;window.__o=o+m;if(!window.__r){window.__r=r;Date.now=()=>window.__r()+window.__o}},ms);
await p.click('#solo');await p.click('#go');await w(400);await skip(p,124000);await w(600);T('solo finish',p.sent.at(-1)==='f|solo',p.sent.at(-1));
let n=p.sent.length;await p.click('#share').catch(()=>{});await w(300);T('share',p.sent.slice(n).join()==='share',p.sent.slice(n).join());
await p.click('#back');await w(200);T('no quit after finish',p.sent.at(-1)==='share');
// daily: leave and come back, then finish
await p.click('#daily');await p.fill('#me','Zed').catch(()=>{});await p.click('#go');await w(300);T('daily start',p.sent.at(-1)==='s|day',p.sent.at(-1));n=p.sent.length;
await p.click('#back');await p.click('#daily');await p.click('#go');await w(300);T('daily resumed, nothing sent',p.sent.length===n,p.sent.slice(n).join());
await skip(p,130000);await w(600);T('daily finish',p.sent.at(-1)==='f|day',p.sent.at(-1));
// closing mid game, returning next day
await p.evaluate(()=>{});const q=await phone();await q.click('#solo');await q.click('#go');await w(400);await q.reload();await q.waitForSelector('#solo');
await q.evaluate(()=>{const o=JSON.parse(localStorage['rattle.tally']);o.game.at-=700000;o.last='2026-12-20';localStorage['rattle.tally']=JSON.stringify(o)});n=q.sent.length;await q.reload();await q.waitForSelector('#solo');await w(300);T('abandoned game + long gap',q.sent.slice(n).join()==='q|solo|e,v|long',q.sent.slice(n).join());
// off switch
await q.click('#counts summary');await q.click('#tally');n=q.sent.length;T('off keeps only the choice',await q.evaluate(()=>localStorage['rattle.tally'])==='{"off":1}');
await q.click('#solo');await q.click('#go');await w(300);await q.click('#back');await q.reload();await q.waitForSelector('#solo');await w(300);T('off sends nothing',q.sent.length===n,q.sent.slice(n).join());
await q.click('#counts summary');await q.screenshot({path:'note.png'});await q.click('#tally');
// pass the phone
await q.click('#pass');await q.click('#go');await q.click('#go');await w(300);T('pass start',/^s\|pass\|hunt\|4\|120\|b\|2$/.test(q.sent.at(-1)),q.sent.at(-1));n=q.sent.length;await skip(q,124000);await w(500);T('pass: turn 1 end sends nothing',q.sent.length===n);await q.click('#back');await w(300);T('pass quit between turns = middle',q.sent.at(-1)==='q|pass|m',q.sent.at(-1));
// play together
const a=await phone(),b=await phone();await a.click('#live');await a.fill('#me','Ann');await a.click('#make');await a.waitForSelector('.code',{timeout:15000});const code=await a.textContent('.code');
await b.click('#live');await b.fill('#me','Bob');await b.fill('#rcode',code);await b.click('#join');await b.waitForSelector('#take',{timeout:15000});await a.waitForFunction(()=>/2 here/.test(document.body.innerText));
let na=a.sent.length,nb=b.sent.length;await a.click('#go');await w(1200);T('live start once, host only, 2 phones',a.sent.slice(na).join()==='s|live|hunt|4|120|b|2'&&b.sent.length===nb,a.sent.slice(na)+' / '+b.sent.slice(nb));
na=a.sent.length;await Promise.all([skip(a,124000),skip(b,124000)]);await a.waitForSelector('#rdy',{state:'attached',timeout:20000});await w(1000);T('live finish once',a.sent.slice(na).join()==='f|live'&&b.sent.length===nb,a.sent.slice(na)+' / '+b.sent.slice(nb));
await a.click('#next');await b.click('#next');await b.waitForSelector('#time',{timeout:15000});await w(500);await b.click('#back');await w(300);T('live player quits',b.sent.at(-1)==='q|live|e',b.sent.at(-1));
T('payload has only day,test,events',Object.keys(a.last).sort().join()==='day,events,test',JSON.stringify(a.last));
T('no errors',!errs.length,errs.join('\n'));
// server
const post=(body)=>fetch(B+'/count',{method:'POST',body:typeof body==='string'?body:JSON.stringify(body)}).then(r=>r.status);
T('rejects unknown event',await post({events:['s|solo|hunt|9|1|b|0']})===400);T('rejects name',await post({events:['Nick']})===400);T('rejects junk',await post('x')===400);T('rejects too many',await post({events:Array(6).fill('share')})===400);
for(const e of['s|solo|run|0|0||0','s|live|sudden|5|0||12','s|pass|ladder|6|0||8','s|live|hunt|6|180|Blse|7','s|late','cs','cf','link'])T('accepts '+e,await post({test:true,events:[e]})===204);
let r=await fetch(B+'/');let t=await r.text();T('page locked',t.includes('type="password"')&&!t.includes('Games started'));
r=await fetch(B+'/',{headers:{cookie:'__Host-stats=9999999999.'+'0'.repeat(64)}});T('forged cookie refused',!(await r.text()).includes('Games started'));
const o=await br.newPage({viewport:{width:390,height:844}});await o.goto(B+'/');await o.fill('#p','wrong');await o.click('button');T('wrong password',/isn’t right/.test(await o.innerText('body')));
await o.fill('#p','correct-horse-battery');await o.click('button');T('signed in',/Real game/.test(await o.innerText('body')),await o.innerText('body'));T('real counts stay empty',/No games counted/.test(await o.innerText('body')));
await o.goto(B+'/?days=14&test=1');console.log((await o.innerText('body')).slice(0,1600));T('no sideways scroll',await o.evaluate(()=>document.documentElement.scrollWidth)===390);await o.screenshot({path:'stats.png',fullPage:true});
let last;for(let i=0;i<31;i++)last=await fetch(B+'/login',{method:'POST',body:new URLSearchParams({password:'x'})}).then(r=>r.status);T('guessing blocked',last===429,last);await o.reload();T('still signed in while blocked',/Real game/.test(await o.innerText('body')));
console.log(ok+' passed, '+bad+' failed');await br.close();process.exit()})().catch(e=>{console.log('CRASH',e.message);process.exit(1)});
