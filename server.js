// Запуск: BOT_TOKEN=123:ABC node server.js   (Node 18+, без зависимостей)
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const PORT=process.env.PORT||3000,BOT_TOKEN=process.env.BOT_TOKEN||"";
const DB=path.join(process.env.DATA_DIR||__dirname,"players.json");
const ONLINE_MS=45000;
const PH=path.join(process.env.DATA_DIR||__dirname,"photos");
try{fs.mkdirSync(PH,{recursive:true})}catch(e){}
// публичный id для ссылки на фото (настоящий id игрока наружу не отдаём)
const pub=id=>crypto.createHash("sha256").update("ph:"+id).digest("hex").slice(0,16);
function who(b){
  if(BOT_TOKEN){const u=verify(b.initData||"");return u?"tg"+u.id:null}
  const id="w"+String(b.id||"").replace(/[^a-z0-9]/gi,"").slice(0,16);return id==="w"?null:id;
}
function setPhoto(b){
  const id=who(b);if(!id||!P[id])return false;
  const me=P[id],f=path.join(PH,pub(id)+".jpg");
  if(b.ph===""){try{fs.unlinkSync(f)}catch(e){}if(REMOTE)rbg(["HDEL",K_PHOTOS,pub(id)]);delete me.pv;dirty=true;return true}
  const m=/^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(b.ph||""));
  if(!m||m[1].length>120000)return false;
  const buf=Buffer.from(m[1],"base64");
  if(buf.length<4||buf[0]!==0xFF||buf[1]!==0xD8)return false;
  fs.writeFileSync(f,buf);if(REMOTE)rbg(["HSET",K_PHOTOS,pub(id),m[1]]);me.pv=Date.now().toString(36);dirty=true;return true;
}
function readPhoto(id){
  try{return "data:image/jpeg;base64,"+fs.readFileSync(path.join(PH,pub(id)+".jpg")).toString("base64")}catch(e){return null}
}
let P={};try{P=JSON.parse(fs.readFileSync(DB,"utf8"))}catch(e){}
let dirty=false;
setInterval(()=>{if(dirty){dirty=false;fs.writeFile(DB,JSON.stringify(P),()=>{})}},10000);
// ===== ОНЛАЙН МАРКЕТ =====
// Лоты хранятся в market.json. Подарок на время продажи "лежит" на сервере (эскроу).
// Деньги продавцу и подарок покупателю приходят через почтовый ящик (inbox): клиент забирает записи при sync
// и подтверждает их (ack), поэтому ничего не теряется, даже если ответ на запрос потерялся.
const MK_DB=path.join(process.env.DATA_DIR||__dirname,"market.json");
let M={lots:[],inbox:{},used:[]};
try{const o=JSON.parse(fs.readFileSync(MK_DB,"utf8"));if(o&&Array.isArray(o.lots))M=Object.assign(M,o)}catch(e){}
let mdirty=false;
setInterval(()=>{if(mdirty){mdirty=false;fs.writeFile(MK_DB,JSON.stringify(M),()=>{})}},3000);

// ===== ВНЕШНЕЕ ХРАНИЛИЩЕ (Upstash Redis, REST) =====
// На бесплатном Render диск временный: файлы стираются при каждом рестарте/деплое/засыпании.
// Если заданы UPSTASH_REDIS_REST_URL и UPSTASH_REDIS_REST_TOKEN, игроки, маркет и фото дополнительно сохраняются в Upstash
// и при старте загружаются оттуда. Без этих переменных сервер работает как раньше (только файлы).
const RURL=(process.env.UPSTASH_REDIS_REST_URL||"").replace(/\/+$/,""),RTOK=process.env.UPSTASH_REDIS_REST_TOKEN||"";
const REMOTE=!!(RURL&&RTOK);
// префикс ключей: чтобы данные игры не пересекались с другими данными в той же базе Upstash
const RP=(process.env.UPSTASH_PREFIX||"tonclk:");
const K_PLAYERS=RP+"players",K_MARKET=RP+"market",K_PHOTOS=RP+"photos";
const SAVE_EVERY=Math.max(10,Number(process.env.SAVE_EVERY_SEC)||60)*1000; // как часто сохранять изменения игроков
async function rpost(p,body){
  const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),20000);
  try{
    const r=await fetch(RURL+p,{method:"POST",headers:{Authorization:"Bearer "+RTOK,"Content-Type":"application/json"},body:JSON.stringify(body),signal:ctl.signal});
    const j=await r.json().catch(()=>null);
    if(!r.ok)throw new Error("HTTP "+r.status+(j&&j.error?" "+j.error:""));
    return j;
  }finally{clearTimeout(t)}
}
async function rcmd(a){const j=await rpost("",a);if(j&&j.error)throw new Error(j.error);return j?j.result:null}
async function rtx(list){ // несколько команд атомарно (MULTI/EXEC)
  const j=await rpost("/multi-exec",list);
  if(!Array.isArray(j))throw new Error("bad reply");
  const e=j.find(x=>x&&x.error);if(e)throw new Error(e.error);
  return j.map(x=>x&&x.result);
}
const rpairs=v=>{const o={};if(Array.isArray(v)){for(let i=0;i+1<v.length;i+=2)o[v[i]]=v[i+1]}else if(v&&typeof v==="object")Object.assign(o,v);return o};
let lastSaved={},lastM=null,lastPSave=0,saving=null,ready=!REMOTE;
async function loadRemote(){
  const pl=rpairs(await rcmd(["HGETALL",K_PLAYERS])),mk=await rcmd(["GET",K_MARKET]);
  const np={};let bad=0;
  for(const [k,v] of Object.entries(pl)){try{const o=JSON.parse(v);if(o&&typeof o==="object"){np[k]=o;lastSaved[k]=v}}catch(e){bad++}}
  if(Object.keys(np).length){P=np;console.log("Игроков загружено из Upstash:",Object.keys(np).length+(bad?" (битых пропущено: "+bad+")":""))}
  else console.log("В Upstash игроков пока нет"+(Object.keys(P).length?", отправим локальные данные":""));
  if(mk){try{const o=JSON.parse(mk);if(o&&Array.isArray(o.lots)){M=Object.assign({lots:[],inbox:{},used:[]},o);lastM=mk;console.log("Маркет загружен из Upstash, лотов:",M.lots.length)}}catch(e){console.error("market parse:",e.message)}}
  else console.log("В Upstash маркета пока нет");
}
// сохраняем только изменившихся игроков (одна команда HSET) и маркет; ничего не теряется при сбое: повторим на следующем тике
function persist(force){
  if(!REMOTE||!ready)return Promise.resolve();
  if(saving)return saving;
  saving=(async()=>{
    const now=Date.now(),mj=JSON.stringify(M),mCh=mj!==lastM,dueP=force||mCh||now-lastPSave>=SAVE_EVERY;
    if(!dueP)return;
    const cmds=[],ch={};
    const arr=[];for(const id of Object.keys(P)){const j=JSON.stringify(P[id]);if(lastSaved[id]!==j){ch[id]=j;arr.push(id,j)}}
    if(arr.length)cmds.push(["HSET",K_PLAYERS,...arr]);
    if(mCh)cmds.push(["SET",K_MARKET,mj]);
    if(!cmds.length){lastPSave=now;return}
    try{await rtx(cmds);Object.assign(lastSaved,ch);if(mCh)lastM=mj;lastPSave=now}
    catch(e){console.error("Upstash: не удалось сохранить, повторим:",e.message)}
  })().finally(()=>{saving=null});
  return saving;
}
setInterval(()=>{persist(false)},3000);
// фото: небольшие фоновые записи с повтором
async function rbg(cmd,n=3){for(let i=0;i<n;i++){try{await rcmd(cmd);return}catch(e){if(i===n-1)console.error("Upstash фото:",e.message);else await new Promise(r=>setTimeout(r,1500*(i+1)))}}}
async function remotePhoto(pubId){
  if(!REMOTE||!ready)return null;
  try{
    const v=await rcmd(["HGET",K_PHOTOS,pubId]);if(typeof v!=="string")return null;
    const buf=Buffer.from(v,"base64");if(buf.length<4||buf[0]!==0xFF||buf[1]!==0xD8)return null;
    try{fs.writeFileSync(path.join(PH,pubId+".jpg"),buf)}catch(e){}
    return buf;
  }catch(e){return null}
}
const MAX_LOTS=20,MAX_PRICE=1e7;
const gidOk=x=>/^[a-z0-9]{1,16}$/.test(String(x||""));
const r2=v=>Math.round(v*100)/100;
const boxOf=id=>(M.inbox[id]||[]).slice(0,50);
function boxPush(id,e){(M.inbox[id]||(M.inbox[id]=[])).push(e);mdirty=true}
// клиент подтверждает полученные записи: они удаляются, а деньги от продаж попадают в учтённый баланс
function ackBox(id,me,ack){
  const box=M.inbox[id];if(!box||!Array.isArray(ack)||!ack.length)return;
  const set=new Set(ack.slice(0,200).map(String));
  const left=box.filter(e=>{if(!set.has(e.k))return true;if(e.t==="sold"||e.t==="promo"||e.t==="wwin"||e.t==="cbr"||e.t==="adv")me.bal+=e.amt;return false});
  if(left.length)M.inbox[id]=left;else delete M.inbox[id];
  mdirty=dirty=true;
}
// тот же ограничитель роста баланса, что и в sync
function clampBal(me,bal,now){
  if(!isFinite(bal)||bal<0)bal=0;
  const dt=Math.max(1,(now-me.seen)/1000),max=me.bal+dt*30+400;
  me.bal=Math.min(bal,max);me.seen=now;
}
function stRemove(me,g,sn){
  const st=me.st;if(!st||typeof st!=="object")return;
  if(st.cp&&Array.isArray(st.cp[g])){
    st.cp[g]=st.cp[g].filter(v=>Number(v)!==sn);
    if(!st.cp[g].length){delete st.cp[g];if(st.own)delete st.own[g]}else if(st.own)st.own[g]=st.cp[g][0];
  }else if(st.own&&Number(st.own[g])===sn)delete st.own[g];
}
function mAuth(b){const id=who(b);if(!id||!P[id])return null;ackBox(id,P[id],b.ack);return id}
function mLots(b){
  const id=mAuth(b);if(!id)return null;
  return{ok:1,inbox:boxOf(id),lots:M.lots.slice(-300).reverse().map(l=>{
    const v=P[l.s]||{};
    return{k:l.k,g:l.g,sn:l.sn,price:l.price,t:l.t,mine:l.s===id,name:v.name||"Игрок",u:pub(l.s),pu:v.pv?pub(l.s):undefined,pv:v.pv}
  })};
}
function mList(b){
  const id=mAuth(b);if(!id)return null;const me=P[id];
  const g=String(b.g||""),sn=Number(b.sn),price=r2(Number(b.price)),k=String(b.k||"").replace(/[^a-z0-9]/gi,"").slice(0,24);
  if(!gidOk(g)||!Number.isInteger(sn)||sn<1||sn>1e7||!k)return{ok:0,err:"bad"};
  if(M.used.includes(k)||M.lots.some(l=>l.k===k))return{ok:1,dup:1,inbox:boxOf(id)}; // повтор того же запроса
  if(!(price>=0.01&&price<=MAX_PRICE))return{ok:0,err:"price"};
  if(M.lots.filter(l=>l.s===id).length>=MAX_LOTS)return{ok:0,err:"limit"};
  if(M.lots.some(l=>l.s===id&&l.g===g&&l.sn===sn))return{ok:0,err:"dup"};
  // владение проверяем по свежему снимку прогресса игрока (клиент делает sync перед выставлением)
  const st=me.st&&typeof me.st==="object"?me.st:{};
  const arr=st.cp&&Array.isArray(st.cp[g])?st.cp[g]:(st.own&&st.own[g]?[st.own[g]]:[]);
  if(!arr.map(Number).includes(sn))return{ok:0,err:"own"};
  stRemove(me,g,sn);
  M.lots.push({k,s:id,g,sn,price,t:Date.now()});
  M.used.push(k);if(M.used.length>5000)M.used.splice(0,1000);
  mdirty=dirty=true;
  return{ok:1,inbox:boxOf(id)};
}
function mBuy(b){
  const id=mAuth(b);if(!id)return null;const me=P[id];
  const i=M.lots.findIndex(l=>l.k===String(b.lot||""));
  if(i<0)return{ok:0,err:"gone"};
  const l=M.lots[i];
  if(l.s===id)return{ok:0,err:"mine"};
  clampBal(me,Number(b.bal),Date.now());
  if(me.bal<l.price)return{ok:0,err:"bal"};
  me.bal-=l.price;
  M.lots.splice(i,1);
  boxPush(id,{k:"b"+l.k,t:"buy",g:l.g,sn:l.sn,cost:l.price});
  boxPush(l.s,{k:"s"+l.k,t:"sold",g:l.g,sn:l.sn,amt:l.price});
  mdirty=dirty=true;
  return{ok:1,inbox:boxOf(id)};
}
function mCancel(b){
  const id=mAuth(b);if(!id)return null;
  const i=M.lots.findIndex(l=>l.k===String(b.lot||"")&&l.s===id);
  if(i<0)return{ok:0,err:"gone"};
  const l=M.lots.splice(i,1)[0];
  boxPush(id,{k:"r"+l.k,t:"ret",g:l.g,sn:l.sn});
  mdirty=true;
  return{ok:1,inbox:boxOf(id)};
}
// ===== ПРОМОКОДЫ =====
// код (в нижнем регистре) -> сколько TON даёт. Каждый код одноразовый для каждого игрока. Чтобы добавить новый, допишите строку.
const PROMOS={
  click:50,
  newyear:127,
  winter:60,
  lucifer:500,
  dodo:111,
};
function mPromo(b){
  const id=mAuth(b);if(!id)return null;const me=P[id];
  const c=String(b.code||"").trim().toLowerCase().slice(0,40);
  if(!Object.prototype.hasOwnProperty.call(PROMOS,c))return{ok:0,err:"bad"};
  if(!Array.isArray(me.promos))me.promos=[];
  if(me.promos.includes(c))return{ok:0,err:"used"};
  me.promos.push(c);
  boxPush(id,{k:"p_"+c,t:"promo",amt:PROMOS[c]});
  mdirty=dirty=true;
  return{ok:1,amt:PROMOS[c],inbox:boxOf(id)};
}
// ===== АДВЕНТ-КАЛЕНДАРЬ =====
// Окошко №1 открывается в день ADV_START_DAY (по умолчанию 11 декабря 2026), каждое следующее - на следующий день, последнее (21) - 31 декабря.
// Время считает сервер (часовой пояс ADV_TZ, по умолчанию Europe/Kiev), поэтому переводом часов на телефоне ничего не открыть.
// Можно задать через переменные окружения: ADV_START_DAY, ADV_MONTH, ADV_YEAR, ADV_TZ.
const ADV_TZ=process.env.ADV_TZ||"Europe/Kiev";
const ADV_Y=Number(process.env.ADV_YEAR)||2026,ADV_M=Number(process.env.ADV_MONTH)||12,ADV_D0=Number(process.env.ADV_START_DAY)||11;
// [сумма TON] или [id подарка, тираж]
const ADV_R=[[50],[61],["xcake",1300],["cocoa",500],[150],[200],[250],["pinkskull",150],[1],[111],[1000],["glamskull",240],[133],[66],[77],[500],[170],[280],[900],["scone",2200],[2027]];
function advNow(now){
  const p=new Intl.DateTimeFormat("en-GB",{timeZone:ADV_TZ,hourCycle:"h23",year:"numeric",month:"numeric",day:"numeric",hour:"numeric",minute:"numeric",second:"numeric"}).formatToParts(new Date(now)),g={};
  p.forEach(x=>{g[x.type]=Number(x.value)});
  const idx=Math.round((Date.UTC(g.year,g.month-1,g.day)-Date.UTC(ADV_Y,ADV_M-1,ADV_D0))/864e5);
  return{avail:Math.max(0,Math.min(ADV_R.length,idx+1)),nl:(86400-(g.hour*3600+g.minute*60+g.second))*1000};
}
// какие окошки уже открыты: объединяем запись игрока, отдельный журнал в M (сохраняется атомарно с почтой) и ещё не забранные награды в почте
function advSet(id,me){const s=new Set((Array.isArray(me.adv)?me.adv:[]).map(Number));const d=M.advd&&M.advd[id];if(Array.isArray(d))d.forEach(x=>s.add(Number(x)));(M.inbox[id]||[]).forEach(e=>{if(e&&typeof e.k==="string"&&/^adv\d+$/.test(e.k))s.add(Number(e.k.slice(3)))});return s}
function advView(me,now,id){const a=advNow(now);return{n:ADV_R.length,avail:a.avail,nl:a.nl,y:ADV_Y,m:ADV_M,d0:ADV_D0,opened:[...advSet(id,me)].sort((x,y)=>x-y)}}
function advState(b){const id=mAuth(b);if(!id)return null;return{ok:1,inbox:boxOf(id),adv:advView(P[id],Date.now(),id)}}
function advOpen(b){
  const id=mAuth(b);if(!id)return null;const me=P[id],now=Date.now(),w=Math.floor(Number(b.w));
  const R=o=>Object.assign({ok:0,inbox:boxOf(id),adv:advView(me,now,id)},o);
  if(!(w>=1&&w<=ADV_R.length))return R({err:"bad"});
  if(!Array.isArray(me.adv))me.adv=[];
  if(advSet(id,me).has(w))return R({err:"opened"});
  if(w>advNow(now).avail)return R({err:"wait"});
  me.adv.push(w);(M.advd||(M.advd={}));M.advd[id]=[...advSet(id,me)];const r=ADV_R[w-1];
  if(typeof r[0]==="number")boxPush(id,{k:"adv"+w,t:"adv",amt:r[0]});
  else boxPush(id,{k:"adv"+w,t:"advg",g:r[0],sn:1+crypto.randomInt(0,r[1])});
  mdirty=dirty=true;persist(false);
  return R({ok:1,w});
}
// ===== ОНЛАЙН КОЛЕСО =====
// Одна общая комната. Первая ставка запускает таймер WAIT мс, потом колесо крутится SPIN мс. Победитель случайный (шанс пропорционален ставке) и забирает весь банк.
// Ставка списывается сразу, выигрыш приходит через почтовый ящик (inbox) после окончания вращения. Состояние хранится в M.wheel (сохраняется в Upstash вместе с маркетом).
const W_WAIT=15000,W_SPIN=7000,W_SHOW=6000,W_MAX=5,W_MIN=1;
function wGet(){if(!M.wheel||typeof M.wheel!=="object"||!Array.isArray(M.wheel.bets)){M.wheel={n:(M.wheel&&M.wheel.n)|0||1,ph:"idle",bets:[],q:0,hist:[]}}if(!Array.isArray(M.wheel.hist))M.wheel.hist=[];return M.wheel}
function wReset(R){R.n++;R.ph="idle";R.bets=[];R.q=0;delete R.t0;delete R.se;delete R.th;delete R.win;mdirty=true}
function wStep(now){
  const R=wGet();
  if(R.ph==="wait"&&now>=R.t0){
    const pot=R.bets.reduce((a,b)=>a+b.amt,0),th=crypto.randomInt(0,3600000)/10000;
    let c=0,win=R.bets.length-1;
    for(let i=0;i<R.bets.length;i++){c+=R.bets[i].amt/pot*360;if(th<c){win=i;break}}
    R.ph="spin";R.th=th;R.win=win;R.se=now+W_SPIN;mdirty=true;
  }
  if(R.ph==="spin"&&now>=R.se){
    const pot=R.bets.reduce((a,b)=>a+b.amt,0),w=R.bets[R.win];
    boxPush(w.id,{k:"ww"+R.n,t:"wwin",amt:pot/100});
    R.hist.push({name:w.name,amt:pot/100,n:R.bets.length});if(R.hist.length>10)R.hist.splice(0,R.hist.length-10);
    R.ph="done";mdirty=dirty=true;
  }
  if(R.ph==="done"&&now>=R.se+W_SHOW)wReset(R);
}
setInterval(()=>{if(ready)try{wStep(Date.now())}catch(e){console.error("wheel:",e.message)}},300);
function wView(id,now){
  const R=wGet(),spun=R.ph==="spin"||R.ph==="done";
  return{n:R.n,ph:R.ph,tl:R.ph==="wait"?Math.max(0,R.t0-now):0,sl:R.ph==="spin"?Math.max(0,R.se-now):0,
    th:spun?R.th:undefined,win:spun?R.win:undefined,max:W_MAX,min:W_MIN,wait:W_WAIT/1000,
    bets:R.bets.map(b=>({name:b.name,amt:b.amt/100,me:b.id===id})),
    hist:R.hist.slice(-6).reverse().map(h=>({name:h.name,amt:h.amt,n:h.n}))};
}
function wState(b){
  const id=mAuth(b);if(!id)return null;
  const now=Date.now();wStep(now);
  return{ok:1,inbox:boxOf(id),w:wView(id,now)};
}
function wBet(b){
  const id=mAuth(b);if(!id)return null;const me=P[id],now=Date.now();
  wStep(now);let R=wGet();
  if(R.ph==="done"){wReset(R)}
  if(R.ph==="spin")return{ok:0,err:"spin",inbox:boxOf(id),w:wView(id,now)};
  const cents=Math.floor(Number(b.amt)*100+1e-6);
  if(!(cents>=W_MIN*100&&cents<=1e9))return{ok:0,err:"amt",inbox:boxOf(id),w:wView(id,now)};
  let mine=R.bets.find(x=>x.id===id);
  if(!mine&&R.bets.length>=W_MAX)return{ok:0,err:"full",inbox:boxOf(id),w:wView(id,now)};
  clampBal(me,Number(b.bal),now);
  if(me.bal*100<cents-1e-6)return{ok:0,err:"bal",inbox:boxOf(id),w:wView(id,now)};
  me.bal-=cents/100;
  if(mine){mine.amt+=cents;mine.name=clean(me.name)}else R.bets.push({id,name:clean(me.name),amt:cents});
  if(R.ph==="idle"){R.ph="wait";R.t0=now+W_WAIT}
  boxPush(id,{k:"wb"+R.n+"_"+(++R.q),t:"wbet",cost:cents/100});
  mdirty=dirty=true;
  return{ok:1,inbox:boxOf(id),w:wView(id,now)};
}
// ===== КЕЙС БАТЛ =====
// Создатель платит за N прокруток выбранного кейса, у соперников есть CB_OPEN мс, чтобы присоединиться (платят столько же).
// Если никто не пришёл, батл отменяется и деньги возвращаются. Подарки выбирает сервер; побеждает тот, у кого выше сумма цен выпавших подарков,
// и забирает ВСЕ подарки батла. Состояние хранится в M.cb (сохраняется в Upstash вместе с маркетом); деньги и подарки приходят через inbox.
const CB_DATA={"gifts":{"honey":[3,50000],"bells":[5,30000],"cake":[6,25000],"box":[8,20000],"wand":[10,12000],"teal":[12,15000],"hat":[14,10000],"pet":[20,7000],"potion":[26,4500],"float":[28,5000],"genie":[30,3000],"shroom":[33,3500],"snake":[36,2500],"tbear":[38,4000],"cookie":[42,3200],"ramen":[45,777],"skull":[52,1800],"starpotion":[58,1800],"jar":[62,1500],"pcandle":[68,1300],"jester":[70,1200],"ring2":[75,600],"nekoh":[80,900],"wetsock":[85,1200],"ring":[90,444],"lush":[90,80000],"surfshark":[95,420],"chick":[100,40000],"yoyo":[110,500],"ring3":[120,333],"pbell":[135,350],"lamp":[150,250],"frog":[150,30000],"ybag":[150,25000],"sharkcone":[175,220],"candle":[180,200],"piratesock":[210,300],"blobfish":[220,280],"glamskull":[240,240],"jellypirate":[260,180],"hcook":[280,120],"gem":[280,12000],"bcap":[300,12000],"pinkskull":[340,150],"bsakura":[380,130],"scandle":[420,110],"cap":[450,10000],"bag":[500,99],"gring":[550,5000],"collar":[650,3000],"helmet":[750,50],"locket":[800,1700],"guardsman":[900,40],"pbag":[900,2500],"gwatch":[3000,300]},"cases":{"budget":{"n":"Бюджетник","p":9,"pool":[["honey",0.29504742],["bells",0.17702845],["cake",0.14752371],["box",0.11064278],["wand",0.08851423],["teal",0.07376185],["hat",0.06322445],["pet",0.04425711]]},"auto":{"n":"Автокликер","p":12,"pool":[["cake",0.22699185],["box",0.17024389],["wand",0.13619511],["teal",0.11349592],["hat",0.09728222],["pet",0.06809755],["potion",0.05238273],["float",0.04864111],["genie",0.04539837],["shroom",0.04127125]]},"ludo":{"n":"ЛудоПриключение","p":30,"pool":[["potion",0.16164555],["float",0.15009944],["genie",0.14009281],["shroom",0.1273571],["snake",0.11674401],["tbear",0.11059959],["cookie",0.10006629],["ramen",0.09339521]]},"vyr":{"n":"Выручка","p":46,"pool":[["snake",0.19051024],["tbear",0.17098426],["cookie",0.1399667],["ramen",0.12192655],["skull",0.09130964],["starpotion",0.07339514],["jar",0.0642303],["pcandle",0.0533956],["jester",0.05038801],["ring2",0.04389356]]},"zalog":{"n":"Залог","p":85,"pool":[["jar",0.15283745],["pcandle",0.12705604],["jester",0.11989942],["ring2",0.10444572],["nekoh",0.09179799],["wetsock",0.08131587],["ring",0.07253175],["surfshark",0.06509775],["yoyo",0.04855431],["ring3",0.04079911],["pbell",0.03223633],["lamp",0.02611143],["sharkcone",0.01918391],["candle",0.01813294]]},"kredit":{"n":"Кредит","p":150,"pool":[["wetsock",0.12120828],["ring",0.11447449],["surfshark",0.10844951],["yoyo",0.09366094],["ring3",0.08585587],["pbell",0.07631632],["lamp",0.06868469],["sharkcone",0.05887259],["candle",0.05723724],["piratesock",0.04906049],["blobfish",0.04683047],["glamskull",0.04292793],["jellypirate",0.03962578],["hcook",0.03679537]]},"casino":{"n":"Казино","p":250,"pool":[["lush",0.36549708],["frog",0.27777778],["gem",0.19005848],["cap",0.12426901],["collar",0.03654971],["locket",0.00584795]]},"morskoy":{"n":"Морской бой","p":140,"pool":[["surfshark",0.54],["sharkcone",0.26],["piratesock",0.11],["blobfish",0.07],["jellypirate",0.02]]}}};
const CB_RND=1500,CB_TAIL=2000,CB_OPEN=Number(process.env.CB_OPEN_MS)||60000,CB_MAXOPEN=3;
function cbGet(){if(!M.cb||typeof M.cb!=="object"||!Array.isArray(M.cb.list))M.cb={seq:(M.cb&&M.cb.seq)|0,list:[]};return M.cb}
function cbRoll(c){const t=c.pool.reduce((a,x)=>a+x[1],0);let r=crypto.randomInt(0,1e9)/1e9*t;for(const x of c.pool){r-=x[1];if(r<0)return x[0]}return c.pool[c.pool.length-1][0]}
const cbCents=g=>Math.round((CB_DATA.gifts[g]?CB_DATA.gifts[g][0]:0)*100);
function cbStep(now){
  const C=cbGet();let ch=false;
  for(const b of C.list){
    if(b.st==="open"&&now>=b.exp){boxPush(b.c.id,{k:"cr"+b.id,t:"cbr",amt:b.cost});b.st="cancel";b.del=now+8000;ch=true}
    else if(b.st==="run"&&now>=b.re){
      const w=b.win==="c"?b.c:b.j;
      b.drops.c.concat(b.drops.j).forEach((g,i)=>boxPush(w.id,{k:"cg"+b.id+"_"+i,t:"cbg",g,sn:1+crypto.randomInt(0,Math.max(1,(CB_DATA.gifts[g]||[0,1000])[1]))}));
      b.st="done";b.del=now+25000;ch=true;
    }
  }
  const n=C.list.length;C.list=C.list.filter(b=>!b.del||now<b.del);
  if(ch||C.list.length!==n){mdirty=dirty=true;persist(false)}
}
setInterval(()=>{if(ready)try{cbStep(Date.now())}catch(e){console.error("cb:",e.message)}},400);
function cbView(id,now){
  return cbGet().list.map(b=>{
    const o={id:b.id,cid:b.cid,cn:b.cn,n:b.n,cost:b.cost,st:b.st,c:{name:b.c.name,me:b.c.id===id},j:b.j?{name:b.j.name,me:b.j.id===id}:null};
    if(b.st==="open")o.left=Math.max(0,b.exp-now);
    if(b.st==="run"||b.st==="done"){o.drops=b.drops;o.win=b.win;o.since=now-b.rs;o.span=b.re-b.rs}
    return o;
  });
}
function cbState(b){const id=mAuth(b);if(!id)return null;const now=Date.now();cbStep(now);return{ok:1,inbox:boxOf(id),list:cbView(id,now)}}
function cbCreate(b){
  const id=mAuth(b);if(!id)return null;const me=P[id],now=Date.now();cbStep(now);const C=cbGet();
  const R=o=>Object.assign({ok:0,inbox:boxOf(id),list:cbView(id,now)},o);
  const cs=CB_DATA.cases[String(b.cid)],n=Math.floor(Number(b.n));
  if(!cs||!(n>=2&&n<=5))return R({err:"bad"});
  if(C.list.filter(x=>x.st==="open"&&x.c.id===id).length>=CB_MAXOPEN)return R({err:"limit"});
  const cents=Math.round(cs.p*n*100);
  clampBal(me,Number(b.bal),now);if(me.bal*100<cents-1e-6)return R({err:"bal"});
  me.bal-=cents/100;
  const bid="b"+(++C.seq);
  C.list.push({id:bid,cid:String(b.cid),cn:cs.n,n,cost:cents/100,st:"open",exp:now+CB_OPEN,c:{id,name:clean(me.name)},j:null});
  boxPush(id,{k:"cc"+bid,t:"cbc",cost:cents/100});
  mdirty=dirty=true;persist(false);
  return R({ok:1});
}
function cbJoin(b){
  const id=mAuth(b);if(!id)return null;const me=P[id],now=Date.now();cbStep(now);const C=cbGet();
  const R=o=>Object.assign({ok:0,inbox:boxOf(id),list:cbView(id,now)},o);
  const bt=C.list.find(x=>x.id===String(b.bid));
  if(!bt||bt.st!=="open")return R({err:"gone"});
  if(bt.c.id===id)return R({err:"own"});
  const cents=Math.round(bt.cost*100);
  clampBal(me,Number(b.bal),now);if(me.bal*100<cents-1e-6)return R({err:"bal"});
  me.bal-=cents/100;
  boxPush(id,{k:"cc"+bt.id+"j",t:"cbc",cost:bt.cost});
  const cs=CB_DATA.cases[bt.cid],dc=[],dj=[];
  for(let i=0;i<bt.n;i++){dc.push(cbRoll(cs));dj.push(cbRoll(cs))}
  const sum=a=>a.reduce((x,g)=>x+cbCents(g),0),sc=sum(dc),sj=sum(dj);
  const win=sc>sj?"c":sj>sc?"j":(crypto.randomInt(0,2)?"c":"j");
  Object.assign(bt,{st:"run",j:{id,name:clean(me.name)},drops:{c:dc,j:dj},win,rs:now,re:now+bt.n*CB_RND+CB_TAIL});
  mdirty=dirty=true;persist(false);
  return R({ok:1});
}
// ===== LIVE-ЛЕНТА: кто что выбил (отдельно для кейсов, апгрейдов и крафтов) =====
// Клиент после выигрыша шлёт /api/live/push, остальные игроки забирают ленту через GET /api/live/feed?m=case|up|craft.
// Хранится только в памяти (это просто «живая» витрина), в Upstash не пишется.
const LIVE={case:[],up:[],craft:[]},LIVE_LAST={};
function livePush(b){
  const id=who(b);if(!id||!P[id])return null;
  const m=String(b.m||"");if(!LIVE[m])return{ok:0,err:"mode"};
  const g=String(b.g||"");if(!gidOk(g))return{ok:0,err:"g"};
  const gs=Array.isArray(b.gs)?b.gs.map(String).filter(gidOk).slice(0,10):[]; // пачка подарков из мульти-открытия: одна карточка на всех
  const k=String(b.k||"").replace(/[^a-z0-9_]/gi,"").slice(0,40);if(!k)return{ok:0,err:"k"};
  const v=Math.max(0,Math.min(1e7,Math.round((Number(b.v)||0)*100)/100));
  const now=Date.now();
  if(now-(LIVE_LAST[id]||0)<600)return{ok:1,skip:1}; // защита от спама
  LIVE_LAST[id]=now;
  const L=LIVE[m];if(L.some(e=>e.k===k))return{ok:1,dup:1};
  const me=P[id];
  L.unshift({k,g,gs:gs.length>1?gs:undefined,v,t:now,name:clean(me.name),av:String(me.av||"").slice(0,16),u:pub(id),pu:me.pv?pub(id):undefined,pv:me.pv});
  while(L.length>30)L.pop();
  return{ok:1};
}
function liveFeed(m){const L=LIVE[m];if(!L)return null;const cut=Date.now()-6*3600*1000;return{ok:1,now:Date.now(),list:L.filter(e=>e.t>cut).slice(0,20)}}
const MROUTES={"/api/promo":mPromo,"/api/live/push":livePush,"/api/adv/state":advState,"/api/adv/open":advOpen,"/api/market/lots":mLots,"/api/market/list":mList,"/api/market/buy":mBuy,"/api/market/cancel":mCancel,"/api/wheel/state":wState,"/api/wheel/bet":wBet,"/api/cb/state":cbState,"/api/cb/create":cbCreate,"/api/cb/join":cbJoin};
function verify(init){
  try{
    const p=new URLSearchParams(init),hash=p.get("hash");p.delete("hash");
    if(!hash)return null;
    const s=[...p.entries()].map(([k,v])=>k+"="+v).sort().join("\n");
    const key=crypto.createHmac("sha256","WebAppData").update(BOT_TOKEN).digest();
    if(crypto.createHmac("sha256",key).update(s).digest("hex")!==hash)return null;
    if(Date.now()/1000-Number(p.get("auth_date")||0)>86400*3)return null;
    return JSON.parse(p.get("user"));
  }catch(e){return null}
}
const clean=s=>String(s||"Игрок").replace(/[<>"&]/g,"").slice(0,24)||"Игрок";
function sync(b){
  let id,name=clean(b.name);
  if(BOT_TOKEN){
    const u=verify(b.initData||"");if(!u)return null;
    id="tg"+u.id;if(!b.name||b.name==="Игрок")name=clean(u.first_name);
  }else{
    id="w"+String(b.id||"").replace(/[^a-z0-9]/gi,"").slice(0,16);if(id==="w")return null;
  }
  const now=Date.now();let bal=Number(b.bal);if(!isFinite(bal)||bal<0)bal=0;
  const me=P[id]||(P[id]={bal:0,seen:now});
  ackBox(id,me,b.ack);
  if(b.restore){me.seen=now;dirty=true}
  else{
    // простая защита: баланс не может расти быстрее разумного темпа
    const dt=Math.max(1,(now-me.seen)/1000),max=me.bal+dt*30+400;
    me.bal=Math.min(bal,max);me.name=name;me.av=String(b.av||"").slice(0,10);me.seen=now;dirty=true;
    // сохраняем полный прогресс игрока, чтобы вернуть его, если у клиента пропал localStorage
    if(b.st&&typeof b.st==="object"&&!Array.isArray(b.st))me.st=Object.assign({},b.st,{bal:me.bal});
  }
  // Очистка топа: в рейтинге, счётчике и месте показываются игроки, которые заходили после момента очистки.
  // Остальные игроки и их балансы не удаляются: как только человек заходит в игру, он снова появляется в топе.
  // Момент очистки запоминается один раз (в данных маркета) и дальше не меняется. Чтобы очистить топ ещё раз,
  // задайте переменную окружения TOP_SINCE (время в миллисекундах, например Date.now()).
  if(!M.topSince){M.topSince=now;mdirty=true}
  const since=Math.max(M.topSince||0,Number(process.env.TOP_SINCE)||0);
  const all=Object.entries(P).filter(x=>x[1].seen>=since).sort((a,b)=>b[1].bal-a[1].bal);
  const rank=all.findIndex(x=>x[0]===id)+1;
  return{
    inbox:boxOf(id),
    st:b.restore?(me.st||null):undefined,
    ph:b.restore&&me.pv?readPhoto(id):undefined,
    online:all.filter(x=>now-x[1].seen<ONLINE_MS).length,total:all.length,me:rank,
    top:all.slice(0,50).map(([k,v])=>({name:v.name||"Игрок",bal:v.bal,av:v.av,u:pub(k),pu:v.pv?pub(k):undefined,pv:v.pv,on:now-v.seen<ONLINE_MS,me:k===id}))
  };
}
// публичный профиль игрока: только безопасные поля, всё из клиентского снимка проверяется и ограничивается
let PUBMAP={},PUBN=0;
function byPub(p){
  const keys=Object.keys(P);
  if(PUBN!==keys.length||!PUBMAP[p]||!P[PUBMAP[p]]){PUBMAP={};for(const x of keys)PUBMAP[pub(x)]=x;PUBN=keys.length}
  return PUBMAP[p]||null;
}
function profile(p){
  const k=byPub(p);if(!k)return null;
  const v=P[k],st=v.st&&typeof v.st==="object"?v.st:{},pr=st.prof&&typeof st.prof==="object"?st.prof:{};
  const gid=x=>/^[a-z0-9]{1,16}$/.test(String(x||""))?String(x):"";
  const num=(x,a,b)=>Math.min(b,Math.max(a,Number(x)||0));
  const own=st.own&&typeof st.own==="object"&&!Array.isArray(st.own)?Object.keys(st.own).filter(gid).slice(0,100):[];
  // номера всех копий каждого подарка (до 10 на подарок), чтобы в чужом профиле были видны одинаковые NFT
  const cp={};
  for(const id of own){
    let a=st.cp&&typeof st.cp==="object"&&Array.isArray(st.cp[id])?st.cp[id]:[st.own[id]];
    a=a.map(Number).filter(v=>Number.isInteger(v)&&v>=1&&v<=1e7).slice(0,10);
    if(!a.length)a=[Math.max(1,Math.min(1e7,Math.floor(Number(st.own[id])||1)))];
    cp[id]=a;
  }
  const bg=(Array.isArray(pr.bg)?pr.bg:[]).slice(0,8).map(o=>({id:gid(o&&o.id),x:num(o&&o.x,0,100),y:num(o&&o.y,0,100),r:num(o&&o.r,-180,180)})).filter(o=>o.id);
  const tot=Math.max(0,Number(st.tot)||0);
  return{
    name:v.name||"Игрок",bal:v.bal||0,on:Date.now()-v.seen<ONLINE_MS,
    pu:v.pv?pub(k):undefined,pv:v.pv,av:gid(v.av),
    user:/^[a-z][a-z0-9_]{4,19}$/.test(String(pr.user||""))?pr.user:"",
    num:gid(pr.num),st:gid(pr.st),col:/^[a-z]{3,10}$/.test(String(pr.col||""))?pr.col:"",bg,own,cp,lv:Math.floor(Math.sqrt(tot/3))+1
  };
}
// сохранить базу при остановке сервера, чтобы не терять последние секунды прогресса
function flush(){try{fs.writeFileSync(DB,JSON.stringify(P))}catch(e){}try{fs.writeFileSync(MK_DB,JSON.stringify(M))}catch(e){}}
async function shutdown(){
  flush();
  if(REMOTE&&ready){try{await Promise.race([(async()=>{if(saving)await saving;await persist(true)})(),new Promise(r=>setTimeout(r,8000))])}catch(e){}}
  process.exit(0);
}
process.on("SIGTERM",shutdown);
process.on("SIGINT",shutdown);
const server=http.createServer((req,res)=>{
  const h={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type"};
  if(req.method==="GET"&&req.url==="/healthz"){res.writeHead(200,{...h,"Content-Type":"application/json","Cache-Control":"no-store"});return res.end(JSON.stringify({ok:1,storage:REMOTE?"upstash":"disk",players:Object.keys(P).length,lots:M.lots.length}))}
  if(req.method==="OPTIONS"){res.writeHead(204,h);return res.end()}
  if(req.method==="POST"&&req.url==="/api/sync"){
    let d="";req.on("data",c=>{d+=c;if(d.length>65536)req.destroy()});
    req.on("end",async()=>{
      let out=null;
      try{
        const body=JSON.parse(d);out=sync(body);
        if(out&&out.ph===null&&REMOTE){const pid=who(body);const bf=pid?await remotePhoto(pub(pid)):null;if(bf)out.ph="data:image/jpeg;base64,"+bf.toString("base64")}
      }catch(e){}
      res.writeHead(out?200:400,{...h,"Content-Type":"application/json"});res.end(JSON.stringify(out||{error:1}));
    });return;
  }
  if(req.method==="POST"&&req.url==="/api/photo"){
    let d="";req.on("data",c=>{d+=c;if(d.length>150000)req.destroy()});
    req.on("end",()=>{
      let ok=false;try{ok=setPhoto(JSON.parse(d))}catch(e){}
      res.writeHead(ok?200:400,{...h,"Content-Type":"application/json"});res.end(JSON.stringify(ok?{ok:1}:{error:1}));
    });return;
  }
  if(req.method==="POST"&&MROUTES[req.url]){
    const fn=MROUTES[req.url];let d="";req.on("data",c=>{d+=c;if(d.length>65536)req.destroy()});
    req.on("end",()=>{
      let out=null;try{out=fn(JSON.parse(d))}catch(e){}
      res.writeHead(out?200:400,{...h,"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(out||{error:1}));
    });return;
  }
  const lm=req.method==="GET"&&/^\/api\/live\/feed\?m=(case|up|craft)$/.exec(req.url);
  if(lm){const out=liveFeed(lm[1]);res.writeHead(200,{...h,"Content-Type":"application/json","Cache-Control":"no-store"});return res.end(JSON.stringify(out))}
  const qm=req.method==="GET"&&/^\/api\/profile\/([a-f0-9]{16})(\?.*)?$/.exec(req.url);
  if(qm){
    const out=profile(qm[1]);
    res.writeHead(out?200:404,{...h,"Content-Type":"application/json","Cache-Control":"no-store"});return res.end(JSON.stringify(out||{error:1}));
  }
  const pm=req.method==="GET"&&/^\/api\/photo\/([a-f0-9]{16})\.jpg(\?.*)?$/.exec(req.url);
  if(pm){
    const send=buf=>{res.writeHead(200,{...h,"Content-Type":"image/jpeg","Cache-Control":"public, max-age=31536000, immutable","X-Content-Type-Options":"nosniff"});res.end(buf)};
    fs.readFile(path.join(PH,pm[1]+".jpg"),async(e,buf)=>{
      if(!e)return send(buf);
      const rb=await remotePhoto(pm[1]);
      if(rb)return send(rb);
      res.writeHead(404,h);res.end();
    });return;
  }
  if(req.method==="GET"&&(req.url==="/"||req.url.startsWith("/?"))){
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});return fs.createReadStream(path.join(__dirname,"index.html")).pipe(res);
  }
  res.writeHead(404);res.end();
});
// Важно: с Upstash сервер начинает работать только после успешной загрузки данных. Иначе пустая база могла бы затереть сохранённую.
(async()=>{
  if(REMOTE){
    for(let i=1;;i++){
      try{await loadRemote();break}
      catch(e){
        console.error("Upstash: не удалось загрузить данные ("+i+"/5):",e.message);
        if(i>=5){console.error("Останавливаюсь, чтобы не затереть данные пустой базой. Проверьте UPSTASH_REDIS_REST_URL и UPSTASH_REDIS_REST_TOKEN.");process.exit(1)}
        await new Promise(r=>setTimeout(r,2000*i));
      }
    }
    ready=true;
  }
  server.listen(PORT,()=>console.log("http://localhost:"+PORT+(REMOTE?"  (хранилище: Upstash)":"  (хранилище: файлы)")));
})();
