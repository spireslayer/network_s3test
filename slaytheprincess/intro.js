const get=id=>document.getElementById(id);
const intro=get('intro'), dialog=get('dialogue'), choices=get('choices'), advance=get('advance');
const canvas=get('intro-art'), ctx=canvas.getContext('2d');
const originPath=p=>p.split('/').map(encodeURIComponent).join('/');
let contents, boil, boilScene, boilAllowed, boilDiag, boilModule;
let sceneRevision=0;
export function stopIntroArt(){
 sceneRevision++;
 boilScene=null;
 boil?.stop();
 boil=null;
}
export async function syncIntroBoil(){
 if(!boilScene || intro.hidden || !boilAllowed?.()){
  boil?.refresh();
  return;
 }
 const current=sceneRevision;
 try{
  boilModule??=import('./intro-boil.js?v=16');
  const {createBoil}=await boilModule;
  if(current!==sceneRevision||!boilAllowed()||intro.hidden)return;
  boil??=createBoil(canvas,()=>!intro.hidden&&boilAllowed(),message=>boilDiag.event('intro-boil-error',{message}));
  boil?.show(boilScene);
 }catch(error){
  if(current!==sceneRevision)return;
  stopIntroArt();
  boilDiag.event('intro-boil-error',{message:String(error)});
 }
}
const art=new Map();
const encoded=new Map();
const browserOpus=Boolean(document.createElement('audio').canPlayType('audio/ogg; codecs="opus"'));
function picture(name){
 if(!art.has(name)){
  const p=new Promise((resolve,reject)=>{
   const img=new Image();img.onload=()=>resolve(img);img.onerror=reject;img.src='intro/'+name+'.webp';
  });
  art.set(name,p);void p.catch(()=>{});
 }
 return art.get(name);
}
function getData(){
 contents??=fetch('intro/story.json',{priority:'high'}).then(r=>{
  if(!r.ok)throw Error('Could not load opening script');
  return r.json();
 });
 return contents;
}
function mediaURL(flavor,path){
 return new URL(flavor+'/'+originPath(path),new URL(window.playConfig.mediaBase,location.href)).href;
}
function voiceBytes(flavor,path,priority='high'){
 const key=flavor+' '+path;
 if(encoded.has(key))return encoded.get(key);
 const fallback='intro/'+encodeURIComponent(path.split('/').at(-1).replace(/\.[^.]+$/,'.m4a'));
 const selected=flavor==='flac'||browserOpus?mediaURL(flavor,path):fallback;
 const load=fetch(selected,{priority}).then(r=>{
  if(!r.ok)throw Error('Voice HTTP '+r.status+' '+path);
  return r.arrayBuffer();
 });
 const item={load,fallback,selected};
 void load.catch(()=>encoded.delete(key));
 encoded.set(key,item);
 return item;
}
function recursivelyVoices(ops){
 const paths=[];
 for(const op of ops){
  if(op[0]==='say')paths.push(op[5]);
  if(op[0]==='if')for(const [,body] of op[1])paths.push(...recursivelyVoices(body));
 }
 return paths;
}
export function prepareIntro(flavor){
 for(const name of ['title','back','middle','front'])void picture(name);
 void getData().then(data=>{
  for(const row of data.opening)voiceBytes(flavor,row[5]);
 });
}
function evaluate(test,vars){
 if(!Array.isArray(test))return test;
 const [op,a,b]=test;
 if(op==='var')return vars[a]??false;
 if(op==='not')return !evaluate(a,vars);
 if(op==='eq')return evaluate(a,vars)===evaluate(b,vars);
 if(op==='ne')return evaluate(a,vars)!==evaluate(b,vars);
 if(op==='and')return test.slice(1).every(t=>evaluate(t,vars));
 if(op==='or')return test.slice(1).some(t=>evaluate(t,vars));
 throw Error('Unknown expression '+op);
}
const clean=text=>text.replace(/\{[^}]*\}/g,'').replace(/\[\[/g,'[').trimEnd();
function waitAdvance(timeout){
 return new Promise(resolve=>{
  const timer=timeout===undefined?undefined:setTimeout(done,timeout);
  const key=e=>{
   if(['Enter',' ','ArrowRight'].includes(e.key)){e.preventDefault();done();}
  };
  function done(){
   clearTimeout(timer);
   window.removeEventListener('keydown',key);
   advance.removeEventListener('click',done);
   resolve();
  }
  advance.addEventListener('click',done,{once:true});
  window.addEventListener('keydown',key);
 });
}
function pickMenu(options){
 return new Promise(resolve=>{
  choices.replaceChildren();
  choices.hidden=false;
  advance.hidden=true;
  for(const option of options){
   const b=document.createElement('button');
   b.type='button';b.textContent=clean(option[0]);
   b.onclick=()=>{choices.hidden=true;advance.hidden=false;resolve(option);};
   choices.append(b);
  }
 });
}
async function playVoice(audio,flavor,path){
 const {load,fallback,selected}=voiceBytes(flavor,path);
 let buffer;
 try{buffer=await audio.decodeAudioData((await load).slice(0));}
 catch(error){
  if(fallback===selected)throw error;
  const r=await fetch(fallback,{priority:'high'});
  if(!r.ok)throw error;
  buffer=await audio.decodeAudioData(await r.arrayBuffer());
 }
 await audio.resume();
 const clip=audio.createBufferSource();
 clip.buffer=buffer;
 clip.connect(audio.destination);
 clip.start();
 return clip;
}
async function draw(name){
 const width=canvas.width,height=canvas.height;
 const forest=name==='forest';
 const images=await Promise.all((forest?['back','middle','front']:[name]).map(picture));
 ctx.fillStyle='#000';ctx.fillRect(0,0,width,height);
 ctx.save();
 if(forest){
  ctx.translate(width,0);ctx.scale(-1,1);
 }
 const [x,y,w,h]=forest?[-45,-38,1050,600]:[0,0,width,height];
 for(const image of images)ctx.drawImage(image,x,y,w,h);
 ctx.restore();
 sceneRevision++;
 if(name==='title'){
  stopIntroArt();
  return;
 }
 const rect=forest?[1-x/width,y/height,-w/width,h/height]:[0,0,1,1];
 boilScene=images.map((image,index)=>({image,rect,transform:index===2?'midwarp':'distortion'}));
 void syncIntroBoil();
}
function musicSource(flavor,path,fallback){
 const a=new Audio(flavor==='opus'&&!browserOpus?fallback:mediaURL(flavor,path));
 a.loop=true;
 a.volume=.7;
 a.play().catch(()=>{});
 return a;
}
export async function playIntro({audio,flavor,ready,diag,motion}){
 boilAllowed=motion;
 boilDiag=diag;
 const data=await getData();
 const vars={ch1_can_cabin:true};
 const tape=[];
 let music=null;
 let prefetchStarted=false;
 let stopped=false;
 const stop=()=>{
  stopped=true;
  const musicSeconds=music?.currentTime||0;
  music?.pause();
  return musicSeconds;
 };
 const state=line=>({line,choices:[...tape],musicSeconds:stop()});
 const prefetch=options=>{
  if(prefetchStarted)return;
  prefetchStarted=true;
  const paths=[...new Set(options.flatMap(o=>recursivelyVoices(o[2])).concat(recursivelyVoices(data.cabin)))];
  diag.event('prefetch',{reason:'opening-choice',count:paths.length});
  let cursor=0;
  const lane=async()=>{
   while(cursor<paths.length&&!stopped){
    const next=paths[cursor++];
    try{await voiceBytes(flavor,next,'low').load;}catch{}
   }
  };
  void lane();void lane();
 };
 const speak=async row=>{
  const [,voiceLine,line,who,text,path]=row;
  const started=performance.now();
  const clip=await playVoice(audio,flavor,path).catch(error=>{
   diag.event('intro-voice-error',{path,message:String(error)});
   throw error;
  });
  dialog.textContent=clean(text);
  diag.event('intro-voice',{line,voiceLine,waitMs:Math.round(performance.now()-started)});
  await waitAdvance();
  clip.stop();
 };
 const run=async(list,defaultJump='cabin_arrival_1')=>{
  for(const row of list){
   const [op,a,b]=row;
   if(op==='say'){
    if(ready())return {state:state(a)};
    await speak(row);
   }else if(op==='set')vars[a]=evaluate(b,vars);
   else if(op==='if'){
    const branch=a.find(([test])=>evaluate(test,vars));
    if(branch){
     const result=await run(branch[1],null);
     if(result)return result;
    }
   }else if(op==='jump')return {jump:a,line:b};
   else if(op==='boundary')return {state:state(a)};
  }
  return defaultJump?{jump:defaultJump}:null;
 };
 intro.hidden=false;
 await draw('title');
 diag.event('title',null);
 const ambience=musicSource(flavor,'audio/looping/uncomfortable ambiance.ogg','intro/ambience.opus');
 await waitAdvance(data.titleMs);
 ambience.pause();
 await draw('forest');
 music=musicSource(flavor,'audio/_music/ch1/The Princess.flac','intro/music.m4a');
 prefetch(data.choices.filter(o=>evaluate(o[1],vars)));
 // Keep both introductory lines in one renderer. Subsequent safe boundaries
 // are voice statements or menus with the original selection history.
 for(const row of data.opening)await speak(row);
 let next={jump:'forest_dialogue'};
 while(next){
  if(next.state)return next.state;
  if(next.jump==='forest_dialogue'){
   if(ready())return state(data.firstMenu);
   const available=data.choices.filter(o=>evaluate(o[1],vars));
   diag.event('intro-menu',{count:available.length});
   const [caption,,body]=await pickMenu(available);
   tape.push(caption);
   next=await run(body);
  }else if(next.jump==='cabin_arrival_1'){
   if(ready())return state(2039);
   try{await draw('cabin');}catch{}
   next=await run(data.cabin,null);
   if(!next)return state(data.cabinMenu);
  }else if(next.jump==='start_get_this_over_with_join'){
   next=await run(data.join);
  }else return state(next.line??data.firstMenu);
 }
 return state(data.firstMenu);
}
