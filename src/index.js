const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const VIDEO_MODEL = "gemini-omni-1.2-flash";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type":"application/json; charset=utf-8","cache-control":"no-store",
    "access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS",
    "access-control-allow-headers":"Content-Type"
  }});
}
async function gemini(path, init, key) {
  const response=await fetch(GEMINI_BASE+path,{...init,headers:{
    "content-type":"application/json","x-goog-api-key":key,...(init?.headers||{})
  }});
  const raw=await response.text(); let data;
  try{data=raw?JSON.parse(raw):{};}catch{data={message:raw.slice(0,500)};}
  if(!response.ok)throw new Error(data?.error?.message||data?.message||"Gemini API HTTP "+response.status);
  return data;
}
function numberInRange(value,fallback,min,max){
  const n=Number(value);return Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n))):fallback;
}
async function generate(request,env){
  if(!env.GEMINI_API_KEY)return json({error:"GEMINI_API_KEY secret is not configured."},503);
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();
  if(!prompt)return json({error:"Please enter a video prompt."},400);
  if(prompt.length>3000)return json({error:"Prompt must be 3000 characters or fewer."},400);
  const seconds=numberInRange(input.duration,8,5,15);
  const ratio=["16:9","9:16","1:1","4:3","3:4"].includes(input.aspectRatio)?input.aspectRatio:"16:9";
  const image=typeof input.image==="string"?input.image.trim():"";
  const imageMode=input.mode==="image"&&Boolean(image);
  if(imageMode&&(!/^data:image\/(png|jpeg|webp);base64,/i.test(image)||image.length>11*1024*1024))
    return json({error:"Starting image must be PNG, JPEG or WebP and under 8 MB."},400);
  const mime=imageMode?(image.match(/^data:(image\/(?:png|jpeg|webp));base64,/i)||[])[1]:"";
  const base64=imageMode?image.slice(image.indexOf(",")+1):"";
  const visual=input.style? " Visual style: "+String(input.style).slice(0,100)+".":"";
  const camera=input.cameraMotion&&input.cameraMotion!=="Auto"?" Camera movement: "+String(input.cameraMotion).slice(0,100)+".":"";
  const audio=String(input.audio||"Auto")==="No audio"?" No audio.":" Add suitable synchronized sound where supported.";
  const fullPrompt=prompt+visual+camera+audio+(imageMode?" Animate the provided starting image while preserving its subject and visual identity.":"");
  const interactionInput=imageMode?[
    {type:"image",data:base64,mime_type:mime},
    {type:"text",text:fullPrompt}
  ]:fullPrompt;
  try{
    const result=await gemini("/interactions",{method:"POST",body:JSON.stringify({
      model:VIDEO_MODEL,input:interactionInput,background:true,store:true,
      response_format:{type:"video",duration:seconds+"s",resolution:"720p",aspect_ratio:ratio,delivery:"uri"}
    })},env.GEMINI_API_KEY);
    const id=result.id||result.interaction_id;
    if(!id)return json({error:"Gemini did not return an interaction ID.",details:result},502);
    return json({video_id:id,status:result.status||"in_progress",model:VIDEO_MODEL,message:"Gemini video request started."},202);
  }catch(error){return json({error:error.message||"Gemini video request failed."},502);}
}
async function status(request,env){
  if(!env.GEMINI_API_KEY)return json({error:"GEMINI_API_KEY secret is not configured."},503);
  const id=new URL(request.url).searchParams.get("video_id");
  if(!id)return json({error:"video_id is required."},400);
  if(id.length>500||!/^[A-Za-z0-9_\-./]+$/.test(id))return json({error:"Invalid interaction ID."},400);
  try{
    const result=await gemini("/interactions/"+encodeURIComponent(id),{method:"GET"},env.GEMINI_API_KEY);
    const state=String(result.status||"in_progress").toLowerCase();
    let videoUrl=null;
    for(const step of (result.steps||[])){
      for(const item of (step.content||[])){
        if(item.type==="video"&&item.uri)videoUrl=item.uri;
        if(item.type==="video"&&item.url)videoUrl=item.url;
      }
    }
    if(!videoUrl&&result.output){
      for(const item of (Array.isArray(result.output)?result.output:[result.output])){
        if(item.type==="video"&&(item.uri||item.url))videoUrl=item.uri||item.url;
      }
    }
    const errors=result.errors||[];
    return json({video_id:id,status:state,videoUrl,message:errors.length?errors.map(e=>e.message||e.code||String(e)).join("; "):result.error?.message||null});
  }catch(error){return json({error:error.message||"Could not check Gemini interaction status."},502);}
}
async function assistPrompt(request,env){
  if(!env.AI||typeof env.AI.run!=="function")return json({error:"Cloudflare Workers AI binding is not configured."},503);
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();if(!prompt)return json({error:"Enter a short idea first."},400);
  if(prompt.length>1800)return json({error:"Idea must be 1800 characters or fewer."},400);
  try{
    const result=await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast",{messages:[
      {role:"system",content:"Rewrite the user's idea as a concise, professional video generation prompt in English. Include subject, action, setting, lighting, composition, camera movement, style and mood. Under 180 words. Return only the prompt."},
      {role:"user",content:"Idea: "+prompt+"\nStyle: "+String(input.style||"Cinematic").slice(0,80)+"\nAspect ratio: "+String(input.aspectRatio||"16:9")+"\nCamera: "+String(input.cameraMotion||"Auto")}
    ],max_tokens:280,temperature:0.7});
    const text=typeof result==="string"?result:(result.response||result.result||"");
    if(!String(text).trim())return json({error:"Cloudflare AI returned an empty response."},502);
    return json({prompt:String(text).trim(),provider:"Cloudflare Workers AI"});
  }catch(error){return json({error:error.message||"Prompt helper failed."},502);}
}
export default {async fetch(request,env){
  const url=new URL(request.url);
  if(request.method==="OPTIONS"&&url.pathname.startsWith("/api/"))return new Response(null,{status:204,headers:{
    "access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"Content-Type","access-control-max-age":"86400"
  }});
  if(url.pathname==="/api/assist"&&request.method==="POST")return assistPrompt(request,env);
  if(url.pathname==="/api/generate"&&request.method==="POST")return generate(request,env);
  if(url.pathname==="/api/status"&&request.method==="GET")return status(request,env);
  if(url.pathname.startsWith("/api/"))return json({error:"API route not found."},404);
  return env.ASSETS.fetch(request);
}};
