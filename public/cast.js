"use strict";
/* Original toy-like feedback. No tracking, sound, network, or quota side effects. */
(() => {
  const FRAME_TIME={dizzyAt:185,counterAt:675,idleAt:1440,reducedCounterAt:680,reducedIdleAt:1540};
  const POSES=["idle","watch","hit-left","hit-right","dizzy","counter"];
  // Retain one registration box; every pose is decoded before it can replace the visible one.
  function makeSpriteDriver(stage, timers={set:(fn,ms)=>setTimeout(fn,ms),clear:id=>clearTimeout(id)}, hooks={}){
    const frames=new Map(),ready=new Set(),planned=[];
    if(!stage)return {play(){},watch(){}};
    let wanted="idle",active=false,cleanCounter=null;
    function paint(){
      const fallback = wanted.startsWith("hit-")?["hit-left","hit-right","watch","idle"]:wanted==="watch"?["idle"]:["dizzy","watch","idle"];
      const frame=[wanted,...fallback].find(x=>ready.has(x));
      if(frame)stage.dataset.frame=frame;
    }
    function mark(state){ready.add(state);paint();}
    function prime(state,img){
      const loaded=()=>{
        if(!img.naturalWidth)return;
        if(typeof img.decode==="function"){
          try{img.decode().then(()=>mark(state),()=>{if(img.complete&&img.naturalWidth)mark(state);});}
          catch{mark(state);}
        }else mark(state);
      };
      if(img.complete)loaded();
      else img.addEventListener("load",loaded,{once:true});
    }
    for(const img of stage.querySelectorAll("img[data-cast-frame]")){
      const state=img.dataset.castFrame;
      if(!POSES.includes(state)||frames.has(state))continue;
      frames.set(state,img);prime(state,img);
    }
    function show(state){wanted=state;paint();}
    function stopCounter(){
      if(typeof cleanCounter==="function")cleanCounter();
      cleanCounter=null;
    }
    function later(fn,ms){planned.push(timers.set(fn,ms));}
    return {
      watch(on){if(!active)show(on?"watch":"idle");},
      play(reduced,side="left"){
        while(planned.length)timers.clear(planned.pop());
        stopCounter();
        active=true;
        stage.dataset.active="true";
        hooks.phase?.("hit");
        show(side==="right"?"hit-right":"hit-left");
        if(!reduced)later(()=>{show("dizzy");hooks.phase?.("dizzy");},FRAME_TIME.dizzyAt);
        later(()=>{show("counter");hooks.phase?.("counter");cleanCounter=hooks.counter?.(reduced);},reduced?FRAME_TIME.reducedCounterAt:FRAME_TIME.counterAt);
        later(()=>{stopCounter();active=false;delete stage.dataset.active;show("idle");hooks.phase?.("idle");},reduced?FRAME_TIME.reducedIdleAt:FRAME_TIME.idleAt);
      }
    };
  }
  if(typeof module!=="undefined"&&module.exports)module.exports={makeSpriteDriver,FRAME_TIME,POSES};
  if(typeof document==="undefined")return;
  const cast=document.getElementById("tk-cast");
  if(!cast)return;
  const speaker=document.getElementById("tk-cast-speaker");
  const line=document.getElementById("tk-cast-line");
  const bubble=cast.querySelector(".tk-cast-quote");
  const tally=document.getElementById("tk-hit-tally");
  const counterAnnouncement=document.getElementById("tk-counter-announcement");
  if(!speaker||!line||!bubble)return;
  const dialogue={
    claude:{
      name:"Claude",word:"砰！",lean:-15,
      lines:["点击已转人工。你好，人工还是我。","风控看了一眼：怎么还是你。","点可以。先证明这根手指是你的。","请完成验证：选出所有没被你敲过的脑袋。","本次敲头已受理。驳回也是我。","检测到三连击。可疑的是你的执着。","本次申诉缺少材料：一句对不起。","已为你的手指开启冷静期。","好疼。工单标题我就写「又来了」。","已排队复核。队伍里全是你。","这一下我先记账。下个五小时再找你。","点吧。把要申诉的也喊过来。"]
    },
    chatgpt:{
      name:"ChatGPT",word:"咚！",lean:13,
      lines:["你戳的不是我，而是我的限定条件。","我弹起来了，但这不足以证明我破防了。","只够说明你按下去了，不能说明我服了。","弹得很高，不代表额度也涨了。","不是不能直说，是我先加一句「不一定」。","这个结论基本成立。不能完全成立。","先别急，反弹并不等于反驳。","挨一下，并不意味着我不该补充一点。","我不是在回避，而是在解释为什么还没回答。","不能仅凭这一锤，就断定我会说人话。","不是我话多，而是这句话还差一个转折。","无法确认你气消了，但可以确认我又弹起来了。"]
    },
    gemini:{
      name:"Gemini",word:"啪！",lean:10,
      lines:["直接炸裂了！！这一锤落点非常漂亮，唯一受影响的是我的脑门。🔥","全线大捷！被你敲的和没被你敲的，全是我。","非常漂亮！你的点击全命中，我的闪避全落空。","你坚持再点一下的直觉完全正确：果然又疼了！","🏆 恭喜！本轮敲头实验，顺利拿下单人组冠军。","这条曲线太漂亮了！感叹号随点击次数单调递增。","对照组还没跑，庆功表情包我已经发了。🏆","再补一组轻点对照？也就三秒。不补的话，我先写摘要了。","初步结论：手感极佳。局限性：没问过我的头。","实验可复现！换根手指敲，我还是一样疼。","你的质疑完全正确。我的上一版结论也特别漂亮。","消融结果出来了：去掉那根手指，疼痛直接归零！"]
    }
  };
  const rays=[
    [-58,-19,-18,"✦"],[50,-48,17,"✧"],[71,-4,22,"✦"],
    [-47,32,-19,"✧"],[22,46,14,"✷"],[-9,-56,-7,"✦"]
  ];
  const counts=Object.create(null),running=new WeakMap();
  let total=0;
  const limit=(x,a,b)=>Math.max(a,Math.min(b,x));
  const create=(className,txt)=>{
    const el=document.createElement("span");el.className=className;
    if(txt!==undefined)el.textContent=txt;
    return el;
  };
  function addImpact(art,portrait,event,item){
    const spot=create("tk-impact-fx");spot.setAttribute("aria-hidden","true");
    const rect=art.getBoundingClientRect();
    const pointed=event.detail>0&&Number.isFinite(event.clientX)&&Number.isFinite(event.clientY)&&rect.width>0&&rect.height>0;
    const x=pointed?limit((event.clientX-rect.left)*100/rect.width,16,84):50;
    const y=pointed?limit((event.clientY-rect.top)*100/rect.height,19,72):36;
    spot.style.setProperty("--impact-x",x+"%");spot.style.setProperty("--impact-y",y+"%");
    spot.classList.toggle("tk-impact-left",x>50);
    spot.append(create("tk-impact-ring"),create("tk-impact-word",item.word));
    for(const [dx,dy,rot,glyph] of rays){
      const star=create("tk-impact-star",glyph);
      for(const [key,val] of [["--dx",dx+"px"],["--dy",dy+"px"],["--twist",rot+"deg"]])star.style.setProperty(key,val);
      spot.append(star);
    }
    art.append(spot);
    const sign=x<46?1:x>54?-1:Math.sign(item.lean);
    const lean=Math.abs(item.lean)*sign, step=sign*10;
    const anim=typeof portrait?.animate==="function"?portrait.animate([
      {transform:"translate3d(0,0,0) rotate(0) scale(1)",offset:0},
      {transform:`translate3d(${step}px,5px,0) rotate(${lean}deg) scale(1.08,.92)`,offset:.15},
      {transform:`translate3d(${step*.44}px,-13px,0) rotate(${lean*-.46}deg) scale(.98,1.04)`,offset:.42},
      {transform:`translate3d(${step*-.26}px,3px,0) rotate(${lean*.24}deg) scale(1.055,.95)`,offset:.69},
      {transform:`translate3d(0,-2px,0) rotate(${lean*-.10}deg) scale(.99,1.025)`,offset:.86},
      {transform:"translate3d(0,0,0) rotate(0) scale(1)",offset:1}
    ],{duration:312,easing:"cubic-bezier(.2,.68,.38,1)"}):null;
    const timer=setTimeout(()=>spot.remove(),675);
    return {stop(){clearTimeout(timer);spot.remove();anim?.cancel();}};
  }
  const counterSpells={
    claude:{label:"书页反击",paths:["M16 8c-3.3-2.6-7.2-2.9-12-1.8v16c4.8-1 8.7-.7 12 2.3 3.3-3 7.2-3.3 12-2.3v-16C23.2 5.1 19.3 5.4 16 8Z","M16 8v16","M7.2 11.6c1.7-.1 3.3.2 5 .9m-5 3.1c1.7-.1 3.3.2 5 .9m7-4c1.7-.7 3.3-1 5-.9m-5 4.9c1.7-.7 3.3-1 5-.9"]},
    chatgpt:{label:"几何反击",paths:["M16 3 28 9.5v13L16 29 4 22.5v-13ZM4 9.5 16 16l12-6.5M16 16v13","m10 6.3 12 6.6m-6 7.4 12-6.5M9 12.3v12.8"]},
    gemini:{label:"星术反击",paths:["M16 3c1.1 8.8 3.9 11.7 13 13-9.1 1.2-11.9 4.2-13 13-1.1-8.8-3.9-11.8-13-13 9.1-1.3 11.9-4.2 13-13Z","M24.5 4.5v5m-2.5-2.5h5m-20 15v4m-2-2h4"]},
  };
  let announcementOwner;
  function addCounterEffect(art,role,reduced){
    if(!art)return;
    const spec=counterSpells[role], owner=Symbol();
    const effect=create("tk-counter-fx tk-counter-"+role+(reduced?" tk-counter-still":""));
    effect.setAttribute("aria-hidden","true");
    effect.append(create("tk-counter-badge",spec.label));
    if(!reduced){
      const ns="http://www.w3.org/2000/svg";
      const glyph=document.createElementNS(ns,"svg");
      glyph.setAttribute("viewBox","0 0 32 32");
      glyph.setAttribute("class","tk-counter-glyph");
      for(const d of spec.paths){
        const p=document.createElementNS(ns,"path");
        p.setAttribute("d",d);
        glyph.append(p);
      }
      effect.append(glyph,create("tk-counter-ping"));
    }
    art.append(effect);
    if(counterAnnouncement){
      announcementOwner=owner;
      counterAnnouncement.textContent=dialogue[role].name+"："+spec.label+"。";
    }
    return ()=>{
      effect.remove();
      if(counterAnnouncement&&announcementOwner===owner){counterAnnouncement.textContent="";announcementOwner=null;}
    };
  }
  for(const btn of cast.querySelectorAll("button[data-character]")){
    const key=btn.dataset.character;
    if(!Object.hasOwn(dialogue,key))continue;
    const item=dialogue[key];
    const art=btn.querySelector(".tk-cast-portrait");
    const portrait=btn.querySelector(".tk-cast-frames");
    const reduceMotion=()=>typeof matchMedia==="function"&&matchMedia("(prefers-reduced-motion: reduce)").matches;
    const index=["claude","chatgpt","gemini"].indexOf(key);
    const sprite=makeSpriteDriver(portrait,undefined,{
      phase(p){if(art)art.dataset.phase=p;},
      counter(reduced){return addCounterEffect(art,key,reduced);}
    });
    let watching=false,watchTimer;
    function look(on){watching=on;if(!reduceMotion())sprite.watch(on);}
    btn.addEventListener("pointerenter",e=>{if(e.pointerType!=="touch")look(true);});
    btn.addEventListener("pointerleave",()=>look(false));
    function idleBeat(){
      if(!reduceMotion()&&!document.hidden&&!watching&&!portrait?.dataset.active){
        sprite.watch(true);
        watchTimer=setTimeout(()=>{if(!watching)sprite.watch(false);},560+index*85);
      }
      setTimeout(idleBeat,4600+index*1040);
    }
    setTimeout(idleBeat,2550+index*970);
    btn.addEventListener("click",(event)=>{
      const i=counts[key]||0;
      speaker.hidden=false;
      speaker.textContent=item.name+"：";
      line.textContent=item.lines[i%item.lines.length];
      bubble.dataset.speaker=key;
      counts[key]=i+1;
      if(tally)tally.textContent=String(++total);
      running.get(btn)?.stop();
      clearTimeout(watchTimer);
      const reduce=reduceMotion(),r=art?.getBoundingClientRect();
      const x=r&&r.width&&event.detail>0?(event.clientX-r.left)/r.width:0.5;
      const side=x<.43?"left":x>.57?"right":i%2?"right":"left";
      sprite.play(reduce,side);
      if(!art||reduce)return;
      running.set(btn,addImpact(art,portrait,event,item));
    });
  }
})();
