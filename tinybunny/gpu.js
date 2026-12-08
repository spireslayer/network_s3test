// Bytes observed from texture uploads, a lower bound on graphics allocations.
{
 const contexts=new WeakMap();
 const textures=new WeakMap();
 let bytes=0;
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
  wrap(proto,'texStorage2D',(gl,[target,levels,format,width,height])=>measure(gl,[target,0,format,width,height,0,0,0,null]));
  wrap(proto,'deleteTexture',(gl,[texture])=>{bytes-=textures.get(texture)??0;textures.delete(texture);});
 }
 window.playTextureMemory=()=>Math.max(0,bytes);
 addEventListener('webglcontextlost',()=>{bytes=0;},true);
}
