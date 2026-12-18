"use strict";
(() => {
  const KEYS=["claude","chatgpt","gemini"], LIMIT=48, SPACING=250, POLL=25000, TIMEOUT=12000;
  const PAUSE_MAX=24*60*60000;
  const count=x=>typeof x==="number"&&Number.isSafeInteger(x)&&x>=0;
  const validId=x=>typeof x==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
  const allCounts=x=>x&&KEYS.every(k=>count(x[k]));
  const monotonic=(prev,next)=>Object.fromEntries(KEYS.map(k=>[k,Math.max(prev?.[k]??0,next[k])]));
  function counterEndpoint(raw,loc){
    if(typeof raw!=="string"||!raw.trim()||!loc)return null;
    try{
      const u=new URL(raw.trim(),loc.href);
      return ["http:","https:"].includes(u.protocol)&&u.origin===loc.origin&&!u.username&&!u.password&&!u.hash?u.href:null;
    }catch{return null;}
  }
  function namespace(loc){
    try{return "xuan-tap-portable:v1:"+encodeURIComponent(new URL(".",loc.href).pathname)+":";}
    catch{return "xuan-tap-portable:v1:file:";}
  }
  function makeUuid(){
    try{
      if(typeof crypto.randomUUID==="function")return crypto.randomUUID().toLowerCase();
      const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
      const hex=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
      return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
    }catch{return null;}
  }
  function retryAfter(s,now){
    if(!s)return 0;
    const ms=/^\d+$/.test(s)?Number(s)*1000:Date.parse(s)-now;
    return Number.isFinite(ms)?Math.min(PAUSE_MAX,Math.max(0,ms)):0;
  }
  if(typeof module!=="undefined"&&module.exports)module.exports={count,validId,allCounts,monotonic,retryAfter,makeUuid,counterEndpoint,namespace};
  if(typeof document==="undefined")return;
  const cast=document.getElementById("tk-cast");
  if(!cast)return;
  const loc=typeof location==="undefined"?null:location;
  const API=counterEndpoint(cast.dataset.countEndpoint,loc),PREFIX=namespace(loc),opsKey=PREFIX+"pending:";
  for(const slot of cast.querySelectorAll("[data-global-slot]"))slot.hidden=!API;
  const status=document.getElementById("tk-hit-privacy");
  const personal=new Map(),global=new Map(),pending=new Map(),done=new Set(),local=Object.create(null),prevLocal=Object.create(null),prevGlobal=Object.create(null);
  const f=new Intl.NumberFormat("zh-CN");
  const common=API?"我的次数只存本机；全球次数来自服务器。":"点击次数只保存在此浏览器，不会上传。";
  let storageReady=true,serverCounts=null,firstRead=true,busy=false,globalPrimed=false;
  let timer=null,due=Infinity,overflow=false,dropped=false;
  const lanes={
    read:{due:Date.now(),hold:0,failures:0,error:null},
    write:{due:Date.now(),hold:0,failures:0,error:null}
  };
  function bumpNum(el){
    if(!el)return;
    el.classList.remove("is-bumped");
    void el.offsetWidth;
    el.classList.add("is-bumped");
  }
  function get(key){try{return localStorage.getItem(key);}catch{storageReady=false;return null;}}
  function set(key,value){try{localStorage.setItem(key,value);}catch{storageReady=false;}}
  function remove(key){try{localStorage.removeItem(key);}catch{storageReady=false;}}
  function localNumber(raw){
    const n=Number(raw);
    return raw!==null&&count(n)?n:0;
  }
  function reason(error){
    if(error?.status===403)return "服务器拒绝（403）";
    if(error?.status===429)return "请求过多（429），将按服务器要求稍后重试";
    if(error?.kind==="timeout")return "连接超时";
    if(error?.kind==="response")return "服务器响应无法读取";
    if(error?.status)return "服务器暂不可用（"+error.status+"）";
    return "网络连接未成功";
  }
  function render(){
    for(const k of KEYS){
      const mine=personal.get(k),shared=global.get(k);
      if(mine){
        const val=local[k];
        mine.textContent=f.format(val);
        if(prevLocal[k]!==undefined&&val>prevLocal[k])bumpNum(mine);
        prevLocal[k]=val;
      }
      if(shared){
        const val=serverCounts?serverCounts[k]:null;
        shared.textContent=val!==null?f.format(val):"—";
        shared.title=serverCounts&&(lanes.read.error||lanes.write.error)?"服务器上次确认的数值":"";
        if(globalPrimed&&val!==null&&prevGlobal[k]!==undefined&&val>prevGlobal[k])bumpNum(shared);
        if(val!==null)prevGlobal[k]=val;
      }
    }
    if(serverCounts)globalPrimed=true;
    if(status){
      const flags=[common];
      if(!storageReady)flags.push("本机存储不可用时，个人计数仅在此页保留。");
      if(API&&!serverCounts&&!lanes.read.error)flags.push("正在连接全球计数。");
      if(lanes.read.error)flags.push("读取失败："+reason(lanes.read.error)+"。");
      if(lanes.write.error)flags.push("写入暂未同步："+reason(lanes.write.error)+"。");
      if(serverCounts&&(lanes.read.error||lanes.write.error))flags.push("显示上次确认值。");
      if(pending.size)flags.push(f.format(pending.size)+" 次等待同步。");
      if(overflow)flags.push("等待同步的点击已满，部分新点击只计本机。");
      if(dropped)flags.push("有点击未被服务器计入。");
      const detail=status.querySelector(".tk-hit-status-text");
      if(detail)detail.textContent=flags.join(" ");
      else status.textContent=flags.join(" ");
    }
  }
  function restore(id,text){
    if(!validId(id)||done.has(id)||pending.has(id)||pending.size>=LIMIT||typeof text!=="string")return;
    try{const o=JSON.parse(text);if(KEYS.includes(o.character)&&Number.isFinite(o.at))pending.set(id,{id,character:o.character,at:o.at});}catch{}
  }
  function reloadPending(){
    try{
      const found=[];
      for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k?.startsWith(opsKey)){const id=k.slice(opsKey.length);if(validId(id))found.push([id,k]);}}
      for(const [id,k] of found)restore(id,get(k));
    }catch{storageReady=false;}
  }
  function queueAtLimit(){
    if(pending.size>=LIMIT)return true;
    if(!storageReady)return false;
    try{let n=0;for(let i=0;i<localStorage.length;i++)if(localStorage.key(i)?.startsWith(opsKey)&&++n>=LIMIT)return true;}catch{storageReady=false;}
    return false;
  }
  function oldest(){
    let out=null;
    for(const o of pending.values())if(!out||o.at<out.at)out=o;
    return out;
  }
  function nextRequest(){
    if(firstRead)return {op:null,lane:lanes.read};
    const op=oldest();
    if(op&&(document.hidden||lanes.write.due<=lanes.read.due))return {op,lane:lanes.write};
    if(!document.hidden)return {op:null,lane:lanes.read};
    return null;
  }
  function schedule(){
    if(!API||busy)return;
    const next=nextRequest(), at=next?.lane.due??Infinity;
    if(at===due)return;
    if(timer!==null)clearTimeout(timer);
    timer=null;due=at;
    if(Number.isFinite(at))timer=setTimeout(()=>{timer=null;due=Infinity;void pump();},Math.max(0,at-Date.now()));
  }
  function nudge(lane,delay=0){
    const now=Date.now();
    lane.due=Math.max(lane.hold,Math.min(lane.due,now+delay));
  }
  async function request(op){
    const control=new AbortController();
    const stop=setTimeout(()=>control.abort(),TIMEOUT);
    try{
      const options={method:op?"POST":"GET",cache:"no-store",credentials:"omit",mode:"same-origin",redirect:"error",signal:control.signal};
      if(op){
        // The page sends no referrer by default. Explicit origin-only policy is needed
        // here so WebKit keeps the Origin header required by the same-origin write gate.
        options.referrerPolicy="strict-origin";
        options.headers={"Content-Type":"application/json","Accept":"application/json"};
        options.body=JSON.stringify({character:op.character,id:op.id});
      }
      const response=await fetch(API,options);
      if(!response.ok){
        const err=new Error("counter unavailable");
        err.status=response.status;err.delay=retryAfter(response.headers.get("Retry-After"),Date.now());throw err;
      }
      let body;
      try{body=await response.json();}
      catch(err){if(control.signal.aborted)throw err;throw Object.assign(Error("invalid body"),{kind:"response"});}
      if(!allCounts(body?.counts))throw Object.assign(Error("invalid body"),{kind:"response"});
      return body.counts;
    }catch(err){
      if(control.signal.aborted)throw Object.assign(Error("counter timed out"),{kind:"timeout"});
      throw err;
    }finally{clearTimeout(stop);}
  }
  function ack(op){
    pending.delete(op.id);done.add(op.id);
    if(done.size>96)done.delete(done.values().next().value);
    remove(opsKey+op.id);
  }
  async function pump(){
    if(busy)return;
    const next=nextRequest();
    if(!next||Date.now()<next.lane.due){schedule();return;}
    const {op,lane}=next;
    firstRead=false;busy=true;
    try{
      const totals=await request(op);
      serverCounts=monotonic(serverCounts,totals);
      lane.hold=0;lane.error=null;lane.failures=0;
      lane.due=Date.now()+(op?SPACING:POLL);
      if(op){
        ack(op);
        if(!pending.size)nudge(lanes.read,SPACING);
      }
    }catch(err){
      lane.error=err||Error("counter unavailable");
      if(op&&[400,409,410,413,422].includes(err?.status)){
        ack(op);dropped=true;
        lane.due=Date.now()+SPACING;
        nudge(lanes.read,SPACING);
      }else{
        lane.failures=Math.min(lane.failures+1,7);
        const cooldown=Math.min(30000,700*2**(lane.failures-1));
        lane.hold=Math.max(lane.hold,Date.now()+(err?.delay||0));
        lane.due=Math.max(Date.now()+cooldown,lane.hold);
      }
    }finally{
      busy=false;
      if(!pending.size)reloadPending();
      render();schedule();
    }
  }
  for(const k of KEYS){
    personal.set(k,cast.querySelector('[data-my-hits="'+k+'"]'));global.set(k,cast.querySelector('[data-global-hits="'+k+'"]'));
    local[k]=localNumber(get(PREFIX+"my:"+k));
    cast.querySelector('button[data-character="'+k+'"]')?.addEventListener("click",()=>{
      local[k]=Math.min(Number.MAX_SAFE_INTEGER,Math.max(local[k],localNumber(get(PREFIX+"my:"+k)))+1);
      set(PREFIX+"my:"+k,String(local[k]));
      if(!API){render();return;}
      const id=makeUuid();
      if(!id)dropped=true;
      else if(queueAtLimit())overflow=true;
      else{
        const row={id,character:k,at:Date.now()};
        pending.set(id,row);set(opsKey+id,JSON.stringify({character:k,at:row.at}));
      }
      render();schedule();
    });
  }
  function reconnect(){
    if(!API)return;
    nudge(lanes.read);
    if(pending.size)nudge(lanes.write);
    schedule();
  }
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)reconnect();});
  if(typeof window!=="undefined"){
    window.addEventListener("online",reconnect);
    window.addEventListener("pageshow",e=>{if(e.persisted)reconnect();});
    window.addEventListener("storage",e=>{
      if(typeof e.key!=="string")return;
      if(e.key.startsWith(opsKey)){
        const id=e.key.slice(opsKey.length);
        if(e.newValue===null)pending.delete(id);
        // Other tabs send their own queued clicks; restore their leftovers on a later reload.
        return;
      }
      for(const k of KEYS)if(e.key===PREFIX+"my:"+k){local[k]=localNumber(e.newValue);render();break;}
    });
  }
  if(API)reloadPending();
  render();if(API)schedule();
})();
