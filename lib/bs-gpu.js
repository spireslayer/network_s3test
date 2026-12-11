// Bytes observed from texture uploads, a lower bound on graphics allocations.
{
 const contexts=new WeakMap();
 const textures=new WeakMap();
 const live=new Map(); // texture -> [w,h] (diagnostics: window.bsTextureList())
 let bytes=0,fbo=0,fboPeak=0,peak=0,peakList=[];
 const state=gl=>{
  let context=contexts.get(gl);
  if(!context){context={unit:0,bindings:new Map()};contexts.set(gl,context);}
  return context;
 };
 const bindKey=(context,target)=>context.unit+':'+target;
 const measure=(gl,args)=>{
  if(args[1]!==0)return;
  const context=state(gl);
  const texture=context.bindings.get(bindKey(context,args[0]));
  if(!texture)return;
  const explicit=args.length>=9;
  const image=explicit?null:args[5];
  const width=explicit?args[3]:image?.videoWidth||image?.naturalWidth||image?.width;
  const height=explicit?args[4]:image?.videoHeight||image?.naturalHeight||image?.height;
  if(!Number.isFinite(width)||!Number.isFinite(height))return;
  const n=width*height*4;
  bytes+=n-(textures.get(texture)??0);
  textures.set(texture,n);
  live.set(texture,[width,height,live.get(texture)?.[2]==='fbo'?'fbo':'tex']);
  if(bytes>peak+1048576){peak=bytes;peakList=[...live.values()].filter(e=>e[0]*e[1]>=262144).map(e=>e.slice(0,2)+'');}
 };
 const wrap=(prototype,name,callback)=>{
  if(!prototype || !Object.hasOwn(prototype,name))return;
  const fn=prototype[name];
  prototype[name]=function(...args){
   const result=fn.apply(this,args);
   callback(this,args);
   return result;
  };
 };
 for(const type of [window.WebGLRenderingContext,window.WebGL2RenderingContext]){
  const proto=type?.prototype;
  wrap(proto,'activeTexture',(gl,[unit])=>{state(gl).unit=unit;});
  wrap(proto,'bindTexture',(gl,[target,texture])=>{
   const context=state(gl);context.bindings.set(bindKey(context,target),texture);
  });
  wrap(proto,'texImage2D',measure);
  // diagnostics: textures attached to framebuffers are render targets (FBO / RTT)
  wrap(proto,'framebufferTexture2D',(gl,[target,attachment,textarget,texture])=>{const e=texture&&live.get(texture);if(e&&e[2]!=='fbo'){e[2]='fbo';fbo+=e[0]*e[1]*4;fboPeak=Math.max(fboPeak,fbo);}});
  wrap(proto,'texStorage2D',(gl,[target,levels,format,width,height])=>measure(gl,[target,0,format,width,height,0,0,0,null]));
  wrap(proto,'deleteTexture',(gl,[texture])=>{bytes-=textures.get(texture)??0;textures.delete(texture);const e=live.get(texture);if(e?.[2]==='fbo')fbo-=e[0]*e[1]*4;live.delete(texture);});
 }
 window.playTextureMemory=()=>Math.max(0,bytes);
 window.bsPeakTextures=()=>[peak>>20,peakList];
 window.bsFboMemory=()=>[+(fbo/1048576).toFixed(1),+(fboPeak/1048576).toFixed(1)];
 window.bsTextureList=()=>[...live.values()].map(([w,h,t])=>[w,h,+(w*h*4/1048576).toFixed(2),t]).sort((a,b)=>b[2]-a[2]);
 addEventListener('webglcontextlost',()=>{bytes=0;},true);
}
