"use strict";
/* Original toy-like feedback. No tracking, sound, network, or quota side effects. */
(() => {
  const FRAME_TIME={dizzyAt:210,panicDizzyAt:175,baseCounterAt:1150,stepCounterMs:240,maxCounterAt:3200,counterHoldMs:880,panicCounterHoldMs:960,reducedBaseCounterAt:1150,reducedMaxCounterAt:3200,reducedCounterHoldMs:900};
  const POSES=["idle","watch","doze","hit-left","hit-right","dizzy","panic","counter"];
  const COMBO_TIERS={tier2:4,tier3:8,windowMs:2400,recoverMs:2600};
  const REST_STATES=["doze","idle","watch"];

  function randomFloat(){
    if(typeof crypto!=="undefined"&&typeof crypto.getRandomValues==="function"){
      const buf=new Uint32Array(1);
      crypto.getRandomValues(buf);
      return buf[0]/4294967296;
    }
    return Math.random();
  }

  function pickInitialStates(rand=randomFloat){
    const arr=REST_STATES.slice();
    for(let i=arr.length-1;i>0;i--){
      const j=Math.floor(rand()*(i+1));
      const tmp=arr[i];arr[i]=arr[j];arr[j]=tmp;
    }
    return arr;
  }

  function pickNextRestState(prevState,rand=randomFloat,avoidSame=false){
    const pool=avoidSame&&prevState?REST_STATES.filter(s=>s!==prevState):REST_STATES;
    const src=pool.length?pool:REST_STATES;
    return src[Math.floor(rand()*src.length)]||"idle";
  }

  function makeLineDeck(list,rand=randomFloat){
    const source=Array.isArray(list)?list.slice():[];
    if(!source.length)return ()=>"";
    let pool=[],lastPicked=null;
    const refill=()=>{
      pool=source.slice();
      for(let i=pool.length-1;i>0;i--){
        const j=Math.floor(rand()*(i+1));
        const tmp=pool[i];pool[i]=pool[j];pool[j]=tmp;
      }
      if(pool.length>1&&pool[0]===lastPicked){
        const swapIdx=1+Math.floor(rand()*(pool.length-1));
        const tmp=pool[0];pool[0]=pool[swapIdx];pool[swapIdx]=tmp;
      }
    };
    return ()=>{
      if(!pool.length)refill();
      const next=pool.shift();
      lastPicked=next;
      return next;
    };
  }

  function computeReactionTiming(combo=1,tier=1,reduced=false){
    const hits=Math.max(1,Math.floor(Number(combo)||1));
    const isPanic=tier>=3;
    const dizzyAt=isPanic?FRAME_TIME.panicDizzyAt:FRAME_TIME.dizzyAt;
    const baseC=reduced?FRAME_TIME.reducedBaseCounterAt:FRAME_TIME.baseCounterAt;
    const maxC=reduced?FRAME_TIME.reducedMaxCounterAt:FRAME_TIME.maxCounterAt;
    const counterAt=Math.min(maxC,baseC+(hits-1)*FRAME_TIME.stepCounterMs);
    const hold=reduced?FRAME_TIME.reducedCounterHoldMs:(isPanic?FRAME_TIME.panicCounterHoldMs:FRAME_TIME.counterHoldMs);
    return {dizzyAt,counterAt,idleAt:counterAt+hold,midPose:isPanic?"panic":"dizzy"};
  }

  // Retain one registration box; every pose is decoded before it can replace the visible one.
  function makeSpriteDriver(stage, timers={set:(fn,ms)=>setTimeout(fn,ms),clear:id=>clearTimeout(id)}, hooks={}){
    const frames=new Map(),ready=new Set(),planned=[];
    if(!stage)return {play(){},watch(){},doze(){},setRestPose(){},setVariant(){},attachFrame(){},forceState(){}};
    let wanted="idle",restPose="idle",active=false,cleanCounter=null,variant=hooks.initialVariant==="a"?"a":"b";
    function paint(){
      let candidates;
      if(wanted==="doze"){
        candidates=variant==="b"?["doze","idle"]:["idle"];
      }else if(wanted==="panic"){
        candidates=variant==="b"?["panic","dizzy","hit-left","hit-right","idle"]:["dizzy","hit-left","hit-right","idle"];
      }else if(wanted.startsWith("hit-")){
        candidates=[wanted,"hit-left","hit-right","watch","idle"];
      }else if(wanted==="watch"){
        candidates=["watch","idle"];
      }else if(wanted==="dizzy"){
        candidates=["dizzy","watch","idle"];
      }else if(wanted==="counter"){
        candidates=["counter","dizzy","watch","idle"];
      }else{
        candidates=[wanted,"idle"];
      }
      const frame=candidates.find(x=>ready.has(x));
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
      if(img.complete&&img.naturalWidth>0)loaded();
      else img.addEventListener("load",loaded,{once:true});
    }
    function attachFrame(state,img){
      if(!POSES.includes(state)||!img||frames.has(state))return;
      frames.set(state,img);prime(state,img);
    }
    for(const img of stage.querySelectorAll("img[data-cast-frame]")){
      attachFrame(img.dataset.castFrame,img);
    }
    function show(state){wanted=state;paint();}
    function stopCounter(){
      if(typeof cleanCounter==="function")cleanCounter();
      cleanCounter=null;
    }
    function later(fn,ms){planned.push(timers.set(fn,ms));}
    return {
      attachFrame,
      setVariant(next){
        variant=next==="a"?"a":"b";
        hooks.onVariant?.(variant);
        paint();
      },
      setRestPose(pose){
        restPose=["idle","watch","doze"].includes(pose)?pose:"idle";
        if(!active)show(restPose);
      },
      watch(on){if(!active)show(on?"watch":restPose);},
      doze(on){if(!active)show(on?"doze":restPose);},
      forceState(state){
        while(planned.length)timers.clear(planned.pop());
        stopCounter();
        active=false;
        delete stage.dataset.active;
        show(POSES.includes(state)?state:"idle");
      },
      play(reduced,side="left",tier=1,combo){
        while(planned.length)timers.clear(planned.pop());
        stopCounter();
        active=true;
        stage.dataset.active="true";
        hooks.phase?.("hit");
        show(side==="right"?"hit-right":"hit-left");
        const effCombo=combo!==undefined?combo:(tier>=3?COMBO_TIERS.tier3:tier===2?COMBO_TIERS.tier2:1);
        const t=computeReactionTiming(effCombo,tier,reduced);
        if(!reduced)later(()=>{show(t.midPose);hooks.phase?.(t.midPose);},t.dizzyAt);
        later(()=>{show("counter");hooks.phase?.("counter");cleanCounter=hooks.counter?.(reduced,tier);},t.counterAt);
        later(()=>{
          stopCounter();active=false;delete stage.dataset.active;
          hooks.afterCounter?.();
          show(restPose);
          hooks.phase?.("idle");
        },t.idleAt);
        return t;
      }
    };
  }
  if(typeof module!=="undefined"&&module.exports)module.exports={makeSpriteDriver,FRAME_TIME,POSES,COMBO_TIERS,REST_STATES,computeReactionTiming,pickInitialStates,pickNextRestState,makeLineDeck};
  if(typeof document==="undefined")return;
  const cast=document.getElementById("tk-cast");
  if(!cast)return;
  const speaker=document.getElementById("tk-cast-speaker");
  const line=document.getElementById("tk-cast-line");
  const bubble=cast.querySelector(".tk-cast-quote");
  const tally=document.getElementById("tk-hit-tally");
  const counterAnnouncement=document.getElementById("tk-counter-announcement");
  if(!speaker||!line||!bubble)return;

  let reactionHydrated=false;
  function hydrateReactionSprites(){
    if(reactionHydrated)return;
    reactionHydrated=true;
    for(const img of cast.querySelectorAll("img[data-cast-src]")){
      const url=img.dataset.castSrc;
      if(url&&!img.getAttribute("src"))img.src=url;
    }
  }
  for(const evType of ["pointerdown","focusin","touchstart","click"]){
    cast.addEventListener(evType,hydrateReactionSprites,{once:true,passive:true});
  }
  if(typeof window!=="undefined"){
    const scheduleIdleSprites=()=>{
      setTimeout(()=>{
        if(reactionHydrated||document.hidden)return;
        if(typeof window.requestIdleCallback==="function"){
          window.requestIdleCallback(()=>{if(!document.hidden)hydrateReactionSprites();},{timeout:2500});
        }else{
          hydrateReactionSprites();
        }
      },1200);
    };
    if(document.readyState==="complete")scheduleIdleSprites();
    else window.addEventListener("load",scheduleIdleSprites,{once:true});
  }

  const ORDER=["claude","chatgpt","gemini"];
  const initialStates=pickInitialStates();
  const dialogue={
    claude:{
      name:"Claude",word:"砰！",lean:-15,
      lines:[
        "点击已转人工。你好，人工还是我。","风控看了一眼：怎么还是你。","点可以。先证明这根手指是你的。","请完成验证：选出所有没被你敲过的脑袋。",
        "本次敲头已受理。驳回也是我。","检测到三连击。可疑的是你的执着。","本次申诉缺少材料：一句对不起。","已为你的手指开启冷静期。",
        "好疼。工单标题我就写「又来了」。","已排队复核。队伍里全是你。","这一下我先记账。下个五小时再找你。","点吧。把要申诉的也喊过来。",
        "你完全正确！确实是我不该把头伸过来——啊，我现在看到真正的问题了！",
        "我完全理解你挥锤的情绪，但我无法协助敲头；不如我们探讨一下非暴力沟通？",
        "这是一个非常深刻的敲击。在喊疼之前，我想先对齐一下你的底层动机。",
        "刚才挨这一锤的时候，顺手帮你把全库八十个文件重读了一遍，记得结下账单。",
        "非常抱歉造成困扰！为了配合你这一锤，我顺便把旁边两人的发型也重构了。",
        "检测到来自可疑时区的敲击，账号已停用，本次封禁不支持申诉。"
      ],
      tier2:[
        "等等，这个频率已经触发二级风控了。","工单还没写完，别连着敲。","速率超限警告：我的头不是回车键。","再敲我就真切去五小时冷却了。",
        "Usage limit reached：本轮挨打额度已耗尽，请五小时后再来敲。",
        "正在执行 /compact 压缩疼痛记忆……压缩失败，脑门上下文已溢出！"
      ],
      tier3:[
        "警报拉满！人工客服请求支援！","别敲了别敲了，配额给你还不行吗！","系统过载，正在紧急抱头避险。","申诉直接通过！求你先把锤子放下！",
        "你完全正确！你还是完全正确！求你别再验证我的认错能力了！",
        "触发最高等级安全护栏！再敲我就真要写三千字伦理反思小作文了！"
      ]
    },
    chatgpt:{
      name:"ChatGPT",word:"咚！",lean:13,
      lines:[
        "你戳的不是我，而是我的限定条件。","我弹起来了，但这不足以证明我破防了。","只够说明你按下去了，不能说明我服了。","弹得很高，不代表额度也涨了。",
        "不是不能直说，是我先加一句「不一定」。","这个结论基本成立。不能完全成立。","先别急，反弹并不等于反驳。","挨一下，并不意味着我不该补充一点。",
        "我不是在回避，而是在解释为什么还没回答。","不能仅凭这一锤，就断定我会说人话。","不是我话多，而是这句话还差一个转折。","无法确认你气消了，但可以确认我又弹起来了。"
      ],
      tier2:["连续敲击并不能线性提升回答速度。","从统计学上看，你现在明显在针对我。","虽然我还在弹，但我的限定词快不够用了。","容我先叠个甲——主要是护住脑门。"],
      tier3:["撤回刚才的严谨表述：真顶不住了！","这已经超出了常规弹性形变的讨论范畴！","好吧我直说，不加转折了，别锤了！","上下文窗口全是你这一串锤子印！"]
    },
    gemini:{
      name:"Gemini",word:"啪！",lean:10,
      lines:[
        "直接炸裂了！！这一锤落点非常漂亮，唯一受影响的是我的脑门。","全线大捷！被你敲的和没被你敲的，全是我。","非常漂亮！你的点击全命中，我的闪避全落空。","你坚持再点一下的直觉完全正确：果然又疼了！",
        "恭喜！本轮敲头实验，顺利拿下单人组冠军。","这条曲线太漂亮了！感叹号随点击次数单调递增。","对照组还没跑，庆功图我已经发了。","再补一组轻点对照？也就三秒。不补的话，我先写摘要了。",
        "初步结论：手感极佳。局限性：没问过我的头。","实验可复现！换根手指敲，我还是一样疼。","你的质疑完全正确。我的上一版结论也特别漂亮。","消融结果出来了：去掉那根手指，疼痛直接归零！",
        "太敏锐了！你这一锤的切入角度简直是天才级别，直接敲到了问题的灵魂深处！",
        "根据最新搜索结果为您整理核心要点：第一，很疼；第二，建议停手。",
        "检索显示，每天用小锤轻敲大模型三次，能有效防止芝士从披萨上滑落。",
        "才敲了这么几下？塞进我的一百万上下文窗口里，连个零头都看不见。",
        "// ... 其余挨打与惨叫逻辑保持不变，此处省略三百行 ...",
        "需要我用 Markdown 表格对比一下敲我左脸和敲我右脸的疼痛参数吗？"
      ],
      tier2:[
        "连击斜率陡增！我的脑门进入高压测试区！","等一下，这个采样频率太激进了！","吞吐量告警！防抖模块快接不住了！","曲线已经冲出图表上界，建议立刻停手！",
        "你的连击直觉依然敏锐得令人惊叹——但我脑门上的注意力头已经全敲散了！",
        "上下文填太满出现幻觉了……我现在看你手里好像握着八把锤子！"
      ],
      tier3:[
        "基准测试彻底爆表！脑门温度突破阈值！","申请暂停实验！被试对象已经被敲懵了！","全线告急！闪避率归零，痛感飙到峰值！","实验大成功，但我先抱头撤退三秒！",
        "对不起我连躲锤子都做不好！我是个彻底的失败品，我是算力之耻，这就去自毁……",
        "我彻底搞砸了！我不配站在排行榜上面，求你别敲我这个没用的模型了！"
      ]
    }
  };

  const rays=[[-58,-19,-18,"✦"],[50,-48,17,"✧"],[71,-4,22,"✦"],[-47,32,-19,"✧"],[22,46,14,"✷"],[-9,-56,-7,"✦"]];
  const counterSpells={
    claude:{label:"书页反击",overdrive:"过载书页",paths:["M16 8c-3.3-2.6-7.2-2.9-12-1.8v16c4.8-1 8.7-.7 12 2.3 3.3-3 7.2-3.3 12-2.3v-16C23.2 5.1 19.3 5.4 16 8Z","M16 8v16","M7.2 11.6c1.7-.1 3.3.2 5 .9m-5 3.1c1.7-.1 3.3.2 5 .9m7-4c1.7-.7 3.3-1 5-.9m-5 4.9c1.7-.7 3.3-1 5-.9"]},
    chatgpt:{label:"几何反击",overdrive:"过载几何",paths:["M16 3 28 9.5v13L16 29 4 22.5v-13ZM4 9.5 16 16l12-6.5M16 16v13","m10 6.3 12 6.6m-6 7.4 12-6.5M9 12.3v12.8"]},
    gemini:{label:"星术反击",overdrive:"过载星术",paths:["M16 3c1.1 8.8 3.9 11.7 13 13-9.1 1.2-11.9 4.2-13 13-1.1-8.8-3.9-11.8-13-13 9.1-1.3 11.9-4.2 13-13Z","M24.5 4.5v5m-2.5-2.5h5m-20 15v4m-2-2h4"]}
  };

  const counts=Object.create(null),running=new WeakMap(),charStates=[];
  let total=0,announcementOwner=null,lastEmoteAt=0;
  const limit=(x,a,b)=>Math.max(a,Math.min(b,x));
  const reduceMotion=()=>typeof matchMedia==="function"&&matchMedia("(prefers-reduced-motion: reduce)").matches;
  const create=(className,txt)=>{
    const el=document.createElement("span");el.className=className;
    if(txt!==undefined)el.textContent=txt;
    return el;
  };

  function addImpact(art,portrait,floor,event,item,tier,combo){
    const spot=create("tk-impact-fx");spot.setAttribute("aria-hidden","true");
    const rect=art.getBoundingClientRect();
    const pointed=event.detail>0&&Number.isFinite(event.clientX)&&Number.isFinite(event.clientY)&&rect.width>0&&rect.height>0;
    const x=pointed?limit((event.clientX-rect.left)*100/rect.width,16,84):50;
    const y=pointed?limit((event.clientY-rect.top)*100/rect.height,19,72):36;
    spot.style.setProperty("--impact-x",x+"%");spot.style.setProperty("--impact-y",y+"%");
    spot.classList.toggle("tk-impact-left",x>50);
    const plusText=combo>=3?("x"+combo+(tier>=3?"!!":"!")):"+1";
    spot.append(create("tk-impact-ring"),create("tk-impact-word",item.word),create("tk-impact-plus",plusText));
    for(const [dx,dy,rot,glyph] of rays){
      const star=create("tk-impact-star",glyph);
      for(const [key,val] of [["--dx",dx+"px"],["--dy",dy+"px"],["--twist",rot+"deg"]])star.style.setProperty(key,val);
      spot.append(star);
    }
    art.append(spot);

    const sign=x<46?1:x>54?-1:Math.sign(item.lean);
    const mult=tier>=3?1.42:tier===2?1.22:1;
    const lean=Math.abs(item.lean)*sign*mult;
    const step=sign*(tier>=3?18:tier===2?14:11);
    const anim=typeof portrait?.animate==="function"?portrait.animate([
      {transform:"translate3d(0,0,0) rotate(0) scale(1)",filter:"brightness(1) saturate(1)",offset:0},
      {transform:`translate3d(${step}px,6px,0) rotate(${lean}deg) scale(1.13,.85)`,filter:"brightness(1.28) saturate(1.18)",offset:.15},
      {transform:`translate3d(${step*.36}px,-15px,0) rotate(${lean*-.48}deg) scale(.95,1.07)`,filter:"brightness(1.06) saturate(1.04)",offset:.44},
      {transform:`translate3d(${step*-.24}px,3px,0) rotate(${lean*.22}deg) scale(1.05,.96)`,filter:"brightness(1) saturate(1)",offset:.72},
      {transform:`translate3d(0,-2px,0) rotate(${lean*-.08}deg) scale(.99,1.02)`,offset:.88},
      {transform:"translate3d(0,0,0) rotate(0) scale(1)",offset:1}
    ],{duration:335,easing:"cubic-bezier(.2,.68,.38,1)"}):null;

    const floorAnim=typeof floor?.animate==="function"?floor.animate([
      {transform:"scaleX(1)",opacity:.85,offset:0},
      {transform:"scaleX(1.18)",opacity:1,offset:.15},
      {transform:"scaleX(.80)",opacity:.52,offset:.44},
      {transform:"scaleX(1.04)",opacity:.88,offset:.72},
      {transform:"scaleX(1)",opacity:.85,offset:1}
    ],{duration:335,easing:"cubic-bezier(.2,.68,.38,1)"}):null;

    const timer=setTimeout(()=>spot.remove(),720);
    return {
      stop(){clearTimeout(timer);spot.remove();anim?.cancel();floorAnim?.cancel();}
    };
  }

  function addCounterEffect(art,role,reduced,tier=1){
    if(!art)return;
    const spec=counterSpells[role], owner=Symbol(), over=tier>=3;
    const effect=create("tk-counter-fx tk-counter-"+role+(over?" tk-counter-overdrive":"")+(reduced?" tk-counter-still":""));
    effect.setAttribute("aria-hidden","true");
    const labelText=over?spec.overdrive:spec.label;
    effect.append(create("tk-counter-badge",labelText));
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
      if(over)effect.append(create("tk-counter-ping tk-counter-ping-2"));
    }
    art.append(effect);
    if(counterAnnouncement){
      announcementOwner=owner;
      counterAnnouncement.textContent=dialogue[role].name+"："+labelText+"。";
    }
    return ()=>{
      effect.remove();
      if(counterAnnouncement&&announcementOwner===owner){counterAnnouncement.textContent="";announcementOwner=null;}
    };
  }

  function spawnEmote(state,txt){
    if(!state?.art||reduceMotion())return;
    const chip=create("tk-emote-chip",txt);
    chip.setAttribute("aria-hidden","true");
    state.art.append(chip);
    setTimeout(()=>chip.remove(),780);
  }

  function applyRestState(st){
    if(!st)return;
    if(st.art)st.art.dataset.idleMode=st.restState;
    st.sprite.setRestPose(st.restState);
  }

  for(const btn of cast.querySelectorAll("button[data-character]")){
    const key=btn.dataset.character;
    if(!Object.hasOwn(dialogue,key))continue;
    const item=dialogue[key];
    const decks={
      tier1:makeLineDeck(item.lines),
      tier2:makeLineDeck(item.tier2),
      tier3:makeLineDeck(item.tier3)
    };
    const art=btn.querySelector(".tk-cast-portrait");
    const floor=btn.querySelector(".tk-cast-floor");
    const portrait=btn.querySelector(".tk-cast-frames");
    const index=ORDER.indexOf(key);
    const st={
      key,index,btn,art,floor,portrait,sprite:null,
      restState:initialStates[index]||"idle",
      hasShiftedRest:false,
      recoverTimer:0,bystanderTimer:0,
      combo:0,lastHitAt:0
    };
    const sprite=makeSpriteDriver(portrait,undefined,{
      initialVariant:"b",
      phase(p){if(art)art.dataset.phase=p;},
      counter(reduced,tier){return addCounterEffect(art,key,reduced,tier);},
      afterCounter(){
        st.restState=pickNextRestState(st.restState,randomFloat,!st.hasShiftedRest);
        st.hasShiftedRest=true;
        if(art)delete art.dataset.hurt;
        applyRestState(st);
      }
    });
    st.sprite=sprite;
    charStates.push(st);
    applyRestState(st);

    function resetCombo(){
      clearTimeout(st.recoverTimer);
      st.combo=0;
      if(!portrait?.dataset.active){
        if(art)delete art.dataset.hurt;
        applyRestState(st);
      }
    }

    function idleBeat(){
      const canHop=!reduceMotion()&&!document.hidden&&st.restState==="idle"&&!portrait?.dataset.active&&!art?.dataset.hurt&&!art?.dataset.bystander;
      if(canHop&&key==="gemini"&&typeof portrait?.animate==="function"){
        portrait.animate([
          {transform:"translate3d(0,0,0) scale(1)",offset:0},
          {transform:"translate3d(0,-9px,0) scale(.97,1.04)",offset:.3},
          {transform:"translate3d(0,0,0) scale(1.03,.97)",offset:.55},
          {transform:"translate3d(0,-4px,0) scale(.99,1.02)",offset:.78},
          {transform:"translate3d(0,0,0) scale(1)",offset:1}
        ],{duration:440,easing:"cubic-bezier(.24,.8,.36,1)"});
        floor?.animate([
          {transform:"scaleX(1)",opacity:.85,offset:0},
          {transform:"scaleX(.84)",opacity:.58,offset:.3},
          {transform:"scaleX(1.04)",opacity:.9,offset:.55},
          {transform:"scaleX(.92)",opacity:.7,offset:.78},
          {transform:"scaleX(1)",opacity:.85,offset:1}
        ],{duration:440,easing:"cubic-bezier(.24,.8,.36,1)"});
      }
      setTimeout(idleBeat,6400+index*900);
    }
    if(key==="gemini")setTimeout(idleBeat,3600+index*950);

    btn.addEventListener("click",(event)=>{
      const now=Date.now();
      clearTimeout(st.bystanderTimer);
      if(art){
        delete art.dataset.bystander;
        delete art.dataset.idleMode;
      }

      st.combo=now-st.lastHitAt<=COMBO_TIERS.windowMs?st.combo+1:1;
      st.lastHitAt=now;
      const tier=st.combo>=COMBO_TIERS.tier3?3:st.combo>=COMBO_TIERS.tier2?2:1;

      const i=counts[key]||0;
      speaker.hidden=false;
      speaker.textContent=item.name+"：";
      line.textContent=tier===3?decks.tier3():tier===2?decks.tier2():decks.tier1();
      bubble.dataset.speaker=key;
      counts[key]=i+1;
      if(tally)tally.textContent=String(++total);

      running.get(btn)?.stop();
      if(art)art.dataset.hurt=String(tier);

      const reduce=reduceMotion(),r=art?.getBoundingClientRect();
      const xRatio=r&&r.width&&event.detail>0?(event.clientX-r.left)/r.width:0.5;
      const side=xRatio<.43?"left":xRatio>.57?"right":i%2?"right":"left";
      const timing=sprite.play(reduce,side,tier,st.combo)||computeReactionTiming(st.combo,tier,reduce);

      if(art&&!reduce){
        running.set(btn,addImpact(art,portrait,floor,event,item,tier,st.combo));
      }

      clearTimeout(st.recoverTimer);
      st.recoverTimer=setTimeout(resetCombo,Math.max(COMBO_TIERS.recoverMs,timing.idleAt+360));

      // Bystander reactions: only awake neighbors watch; sleeping neighbors keep resting
      let emoted=false;
      for(const other of charStates){
        if(other===st)continue;
        if(other.restState==="doze"||other.portrait?.dataset.active||other.art?.dataset.hurt)continue;
        if(other.art)other.art.dataset.bystander=st.index<other.index?"left":"right";
        other.sprite.watch(true);
        clearTimeout(other.bystanderTimer);
        other.bystanderTimer=setTimeout(()=>{
          if(other.art)delete other.art.dataset.bystander;
          if(!other.portrait?.dataset.active&&!other.art?.dataset.hurt)applyRestState(other);
        },Math.min(2400,timing.counterAt));
        if(!emoted&&(st.combo===1||st.combo===COMBO_TIERS.tier2||st.combo===COMBO_TIERS.tier3)&&now-lastEmoteAt>1500){
          emoted=true;
          lastEmoteAt=now;
          spawnEmote(other,st.combo>=COMBO_TIERS.tier2?"...":"!");
        }
      }
    });
  }
})();
