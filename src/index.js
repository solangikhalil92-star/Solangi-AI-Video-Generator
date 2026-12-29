const VIDEO_MODEL = "lightricks/ltx-2-3-fast";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type":"application/json; charset=utf-8","cache-control":"no-store",
    "access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS",
    "access-control-allow-headers":"Content-Type, X-Drive-Upload-Code"
  }});
}
function numberInRange(value,fallback,min,max){
  const n=Number(value);return Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n))):fallback;
}
function resolutionFor(ratio, quality){
  // LTX-2.3 Fast accepts only its documented landscape/portrait sizes; square and other ratios safely map to landscape.
  const portrait=ratio==="9:16"||ratio==="3:4";
  if(quality==="Ultra")return portrait?"2160x3840":"3840x2160";
  if(quality==="High")return portrait?"1080x1920":"1920x1080";
  return portrait?"720x1280":"1280x720";
}
async function generate(request,env){
  if(!env.AI||typeof env.AI.run!=="function")return json({error:"Cloudflare Workers AI binding is not configured."},503);
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();
  if(!prompt)return json({error:"Please enter a video prompt."},400);
  if(prompt.length>3000)return json({error:"Prompt must be 3000 characters or fewer."},400);
  const requestedSeconds=numberInRange(input.duration,6,3,20);
  // Model-safe duration values; UI options such as 4 or 5 seconds are rounded up to 6.
  const seconds=[6,8,10,12,14,16,18,20].reduce((best,n)=>Math.abs(n-requestedSeconds)<Math.abs(best-requestedSeconds)?n:best,6);
  const ratio=["16:9","9:16","1:1","4:3","3:4"].includes(input.aspectRatio)?input.aspectRatio:"16:9";
  const image=typeof input.image==="string"?input.image.trim():"";
  const imageMode=input.mode==="image"&&Boolean(image);
  if(imageMode){
    return json({error:"Cloudflare LTX image-to-video requires a publicly reachable HTTPS image URL (image_uri). This app currently uploads the image as inline base64. Text-to-video is connected; image upload stays available but needs secure image hosting integration before it can animate images."},422);
  }
  const style=input.style?" Visual style: "+String(input.style).slice(0,100)+".":"";
  const camera=input.cameraMotion&&input.cameraMotion!=="Auto"?" Camera movement: "+String(input.cameraMotion).slice(0,100)+".":"";
  const audio=String(input.audio||"Auto")==="No audio"?" Generate without audio.":" Include synchronized audio if supported.";
  const fullPrompt=prompt+style+camera+audio;
  const resolution=resolutionFor(ratio,String(input.quality||"Standard"));
  const fps=24;
  try{
    const result=await env.AI.run(VIDEO_MODEL,{
      prompt:fullPrompt,duration:seconds,resolution,fps,generate_audio:String(input.audio||"Auto")!=="No audio"
    });
    const videoUrl=result?.result?.video||result?.video||result?.video_url||result?.url;
    const state=String(result?.state||result?.status||"").toLowerCase();
    if(videoUrl){
      let drive={saved:false,reason:"Google Drive is not connected."};
      if(env.DRIVE_TOKENS&&env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET&&await env.DRIVE_TOKENS.get("google_refresh_token")){
        try{drive=await uploadVideoToDrive(videoUrl,env);}catch(e){drive={saved:false,reason:e?.message||"Drive upload failed."};}
      }
      return json({status:"completed",videoUrl,model:VIDEO_MODEL,drive,message:drive.saved?"Video generated and saved to Google Drive.":"Video generated; Google Drive save status: "+drive.reason});
    }
    const id=result?.id||result?.task_id||result?.request_id;
    if(id)return json({video_id:String(id),status:state||"processing",model:VIDEO_MODEL,message:"Video generation started."},202);
    return json({error:"Cloudflare Workers AI returned an unexpected response. Check Worker logs for model output.",details:result},502);
  }catch(error){
    const message=error?.message||String(error)||"Cloudflare video generation failed.";
    // Return provider diagnostics to the app so 7003 can be diagnosed instead of hiding the rejected input detail.
    return json({error:message,errorName:error?.name||"Error",errorCause:error?.cause?String(error.cause):null,model:VIDEO_MODEL,requestUsed:{duration:seconds,resolution,fps,generate_audio:String(input.audio||"Auto")!=="No audio"},tip:"If this is 7003, check the full provider error in the response; it often identifies the invalid input field."},502);
  }
}
async function generateVoice(request,env){if(!env.GEMINI_API_KEY)return json({error:"Gemini API key missing."},503);let x;try{x=await request.json()}catch{return json({error:"Invalid JSON."},400)}const text=String(x.text||"").trim(),voice=String(x.voice||"Kore"),language=String(x.language||"English");if(!text||text.length>700)return json({error:"Narration text required (max 700 chars)."},400);if(!["Kore","Aoede","Charon","Fenrir"].includes(voice))return json({error:"Invalid voice."},400);const r=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-tts:generateContent?key="+encodeURIComponent(env.GEMINI_API_KEY),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({contents:[{parts:[{text:"Speak in "+language+" naturally and clearly: "+text}]}],generationConfig:{responseModalities:["AUDIO"],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:voice}}}}})});const d=await r.json();if(!r.ok)return json({error:d.error?.message||"Gemini TTS error"},502);const p=d.candidates?.[0]?.content?.parts?.find(z=>z.inlineData?.data);if(!p)return json({error:"No audio returned."},502);const raw=Uint8Array.from(atob(p.inlineData.data),c=>c.charCodeAt(0)),rate=24000,head=new ArrayBuffer(44),v=new DataView(head);const wr=(o,t)=>{for(let i=0;i<t.length;i++)v.setUint8(o+i,t.charCodeAt(i))};wr(0,"RIFF");v.setUint32(4,36+raw.length,true);wr(8,"WAVE");wr(12,"fmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);wr(36,"data");v.setUint32(40,raw.length,true);const wav=new Uint8Array(44+raw.length);wav.set(new Uint8Array(head));wav.set(raw,44);let bin="";for(let i=0;i<wav.length;i+=32768)bin+=String.fromCharCode(...wav.subarray(i,i+32768));return json({audio:btoa(bin),mimeType:"audio/wav",voice,language});}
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

function htmlPage(title,message){
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head><body style="font:16px system-ui;max-width:620px;margin:12vh auto;padding:24px;background:#101827;color:#f8fafc"><h2>${title}</h2><p>${message}</p></body></html>`,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
}
async function googleConnect(request,env){
  if(!env.DRIVE_TOKENS||!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET||!env.DRIVE_CONNECT_CODE)
    return htmlPage("Google Drive setup incomplete","The Worker needs DRIVE_TOKENS, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and DRIVE_CONNECT_CODE secrets/bindings.");
  const url=new URL(request.url);
  if(url.searchParams.get("key")!==env.DRIVE_CONNECT_CODE)return json({error:"Unauthorized. Add your private Drive connection code."},401);
  const state=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
  await env.DRIVE_TOKENS.put("oauth_state:"+state,"pending",{expirationTtl:600});
  const redirectUri=url.origin+"/api/google/callback";
  const auth=new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.searchParams.set("client_id",env.GOOGLE_CLIENT_ID);
  auth.searchParams.set("redirect_uri",redirectUri);
  auth.searchParams.set("response_type","code");
  auth.searchParams.set("scope","https://www.googleapis.com/auth/drive.file");
  auth.searchParams.set("access_type","offline");
  auth.searchParams.set("prompt","consent");
  auth.searchParams.set("state",state);
  return Response.redirect(auth.toString(),302);
}
async function googleCallback(request,env){
  const url=new URL(request.url), code=url.searchParams.get("code"), state=url.searchParams.get("state");
  if(url.searchParams.get("error"))return htmlPage("Google Drive connection cancelled","Google did not authorize Drive access. You can close this page.");
  if(!code||!state||!env.DRIVE_TOKENS||!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)
    return htmlPage("Google Drive connection failed","Missing OAuth code, state, KV binding or Google OAuth secrets.");
  const stateKey="oauth_state:"+state;
  const valid=await env.DRIVE_TOKENS.get(stateKey);
  await env.DRIVE_TOKENS.delete(stateKey);
  if(!valid)return htmlPage("Google Drive connection failed","The security state is invalid or expired. Start the connection again.");
  const redirectUri=url.origin+"/api/google/callback";
  const body=new URLSearchParams({code,client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,redirect_uri:redirectUri,grant_type:"authorization_code"});
  const tokenResponse=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body});
  const tokens=await tokenResponse.json();
  if(!tokenResponse.ok)return htmlPage("Google Drive connection failed","Google token exchange failed: "+String(tokens.error_description||tokens.error||"Unknown error"));
  if(tokens.refresh_token)await env.DRIVE_TOKENS.put("google_refresh_token",tokens.refresh_token);
  else if(!await env.DRIVE_TOKENS.get("google_refresh_token"))return htmlPage("Google Drive connection incomplete","Google did not return a refresh token. Revoke this app's access in your Google Account and try connecting again.");
  return htmlPage("Google Drive connected","Your Google Drive account is connected to this video generator. You can close this page.");
}
async function driveStatus(env){
  if(!env.DRIVE_TOKENS)return json({connected:false,error:"DRIVE_TOKENS KV binding is missing."},503);
  return json({connected:Boolean(await env.DRIVE_TOKENS.get("google_refresh_token"))});
}
async function uploadVideoToDrive(videoUrl,env){
  const refresh=await env.DRIVE_TOKENS.get("google_refresh_token");
  if(!refresh)return {saved:false,reason:"Google Drive is not connected."};
  const tokenRes=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,refresh_token:refresh,grant_type:"refresh_token"})});
  const token=await tokenRes.json();
  if(!tokenRes.ok)return {saved:false,reason:"Google access token refresh failed: "+String(token.error||"unknown error")};
  const videoRes=await fetch(videoUrl);
  if(!videoRes.ok)return {saved:false,reason:"Could not download generated video for Drive upload (HTTP "+videoRes.status+")."};
  const bytes=await videoRes.arrayBuffer();
  if(bytes.byteLength>90*1024*1024)return {saved:false,reason:"Video exceeds the 90 MB upload limit for this automatic upload method."};
  const boundary="drive_upload_"+crypto.randomUUID().replace(/-/g,"");
  const metadata={name:"Solangi AI Video "+new Date().toISOString().replace(/[:.]/g,"-")+".mp4",mimeType:"video/mp4"};
  const prefix=new TextEncoder().encode("--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"+JSON.stringify(metadata)+"\r\n--"+boundary+"\r\nContent-Type: video/mp4\r\n\r\n");
  const suffix=new TextEncoder().encode("\r\n--"+boundary+"--");
  const multipart=new Uint8Array(prefix.byteLength+bytes.byteLength+suffix.byteLength);
  multipart.set(prefix,0);multipart.set(new Uint8Array(bytes),prefix.byteLength);multipart.set(suffix,prefix.byteLength+bytes.byteLength);
  const upload=await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",{method:"POST",headers:{Authorization:"Bearer "+token.access_token,"Content-Type":"multipart/related; boundary="+boundary},body:multipart});
  const file=await upload.json();
  if(!upload.ok)return {saved:false,reason:"Google Drive upload failed: "+String(file.error?.message||upload.status)};
  return {saved:true,fileId:file.id,name:file.name,webViewLink:file.webViewLink||null};
}


async function oriorApi(env,path,method="GET",body,idempotencyKey){
  const apiKey=String(env.ORIAN_API_KEY||env.ORIOR_API_KEY||"").trim();
  if(!apiKey)throw new Error("Orian/Orior API key missing. Add the ORIAN_API_KEY secret to the solangi-ai-video-generator Worker.");
  const headers={Authorization:"Bearer "+apiKey};
  if(body)headers["content-type"]="application/json";
  if(idempotencyKey)headers["Idempotency-Key"]=idempotencyKey;
  const response=await fetch("https://www.oriorai.com/api/v1"+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
    const detail=data.error?.message||data.error||data.message||("Orior API HTTP "+response.status);
    const code=data.error?.code||data.code||"ORIOR_API_ERROR";
    throw new Error(code+": "+detail);
  }
  return data;
}
async function oriorKeyCheck(env){
  const apiKey=String(env.ORIAN_API_KEY||env.ORIOR_API_KEY||"").trim();
  if(!apiKey)return json({ok:false,provider:"Orior",code:"API_KEY_MISSING",error:"ORIAN_API_KEY secret is missing from the production Worker."},503);
  try{
    const response=await fetch("https://www.oriorai.com/api/v1/account",{headers:{Authorization:"Bearer "+apiKey}});
    const data=await response.json().catch(()=>({}));
    if(!response.ok){
      const code=data.error?.code||data.code||"ORIOR_API_ERROR";
      const message=data.error?.message||data.message||("Orior account check failed (HTTP "+response.status+").");
      return json({ok:false,provider:"Orior",httpStatus:response.status,code,error:message,tip:response.status===401?"The key is invalid, revoked, copied incorrectly, or belongs to a different Orior account. Create a new API key in Orior Dashboard → Developers and replace the Cloudflare ORIAN_API_KEY secret.": "Check the Orior account and API key permissions."},response.status===401?401:502);
    }
    return json({ok:true,provider:"Orior",message:"API key accepted. Orior account authentication is working."});
  }catch(error){
    return json({ok:false,provider:"Orior",code:"NETWORK_ERROR",error:error?.message||"Could not reach Orior."},502);
  }
}

async function oriorGenerate(request,env){
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();
  if(!prompt)return json({error:"Please enter a video prompt."},400);
  if(prompt.length>5000)return json({error:"Prompt must be 5000 characters or fewer for Orior Seedance 2.5."},400);
  const mode=input.mode==="image"?"image":"text";
  const ratio=["16:9","9:16","1:1","4:3","3:4","21:9","adaptive"].includes(input.aspectRatio)?input.aspectRatio:"16:9";
  const requested=numberInRange(input.duration,8,1,30);
  const duration=String([4,8,12].reduce((best,n)=>Math.abs(n-requested)<Math.abs(best-requested)?n:best,4));
  const quality=String(input.quality||"Standard");
  const resolution=quality==="Ultra"?"1080p":quality==="High"?"720p":"480p";
  const audio=String(input.audio||"Auto")!=="No audio";
  const style=input.style&&input.style!=="Cinematic"?" Visual style: "+String(input.style).slice(0,100)+".":"";
  const camera=input.cameraMotion&&input.cameraMotion!=="Auto"?" Camera movement: "+String(input.cameraMotion).slice(0,100)+".":"";
  const fullPrompt=[prompt,style,camera].filter(Boolean).join(" ");
  const payload={model:"seedance-2.5",prompt:fullPrompt,duration,resolution,aspect_ratio:ratio,audio};
  if(mode==="image"){
    const image=String(input.image||"").trim();
    if(!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image))
      return json({error:"Please upload a valid PNG, JPG or WebP starting image."},400);
    if(image.length>20*1024*1024)return json({error:"Image is too large. Please upload an image under 15 MB."},413);
    payload.start_frame=image;
  }
  try{
    // Quote first: report the provider's actual credit price before creating a billable job.
    const quote=await oriorApi(env,"/quote","POST",{type:"video",...payload});
    const estimatedCredits=quote.credits??quote.total_credits??quote.price??null;
    const created=await oriorApi(env,"/videos","POST",payload,crypto.randomUUID());
    const id=created.id||created.generation?.id;
    if(!id)return json({error:"Orior accepted the request but returned no generation ID.",provider:"Orior",details:created},502);
    return json({status:created.status||"queued",video_id:String(id),project_id:String(id),credits_charged:created.credits??estimatedCredits,estimated_credits:estimatedCredits,provider:"Orior",model:payload.model,mode,duration,resolution},202);
  }catch(error){
    const message=error?.message||"Orior video generation failed.";
    const insufficient=/INSUFFICIENT_CREDITS|insufficient credits/i.test(message);
    return json({error:message,provider:"Orior",code:insufficient?"INSUFFICIENT_CREDITS":"ORIOR_ERROR",tip:insufficient?"Add credits to your Orior account or lower the model, resolution, or duration.":"Check the Orior API key, selected model settings, and Orior API dashboard."},insufficient?402:502);
  }
}
async function saveOriorVideoToDriveOnce(videoId,videoUrl,env){
  if(!env.DRIVE_TOKENS||!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)
    return {saved:false,reason:"Google Drive configuration is incomplete; existing Drive settings were not changed."};
  const key="orior_drive_saved:"+videoId;
  const existing=await env.DRIVE_TOKENS.get(key);
  if(existing){
    try{return JSON.parse(existing);}catch{return {saved:false,pending:true,reason:"Google Drive upload is already being processed."};}
  }
  await env.DRIVE_TOKENS.put(key,JSON.stringify({saved:false,pending:true}),{expirationTtl:900});
  try{
    const result=await uploadVideoToDrive(videoUrl,env);
    if(result.saved){
      await env.DRIVE_TOKENS.put(key,JSON.stringify(result));
      return result;
    }
    await env.DRIVE_TOKENS.delete(key);
    return result;
  }catch(error){
    await env.DRIVE_TOKENS.delete(key);
    return {saved:false,reason:error?.message||"Google Drive upload failed."};
  }
}
async function oriorStatus(request,env){
  const url=new URL(request.url);
  const id=String(url.searchParams.get("video_id")||url.searchParams.get("project_id")||"").trim();
  if(!id||id.length>200)return json({error:"A valid Orior generation ID is required."},400);
  try{
    const data=await oriorApi(env,"/generations/"+encodeURIComponent(id));
    const state=String(data.status||"processing").toLowerCase();
    const result=data.result||{};
    const videoUrl=result.url||result.video_url||result.video||data.video_url||data.url||null;
    const error=data.error?.message||data.error?.detail||data.error||null;
    let drive=null;
    if(videoUrl&&["completed","complete","succeeded","success"].includes(state)){
      drive=await saveOriorVideoToDriveOnce(id,videoUrl,env);
    }
    return json({status:state,videoUrl,video_url:videoUrl,url:videoUrl,project_id:id,credits_charged:data.credits??null,refunded_credits:data.refunded_credits??0,error,provider:"Orior",model:data.model||null,drive});
  }catch(error){return json({error:error.message||"Could not retrieve Orior generation status.",provider:"Orior"},502);}
}

async function zhipuApi(env,path,method="GET",body){
  const apiKey=String(env.ZHIPU_API_KEY||env.BIGMODEL_API_KEY||"").trim();
  if(!apiKey)throw new Error("Zhipu API key missing. Add ZHIPU_API_KEY to the Cloudflare Worker secrets.");
  const response=await fetch("https://open.bigmodel.cn/api/paas/v4"+path,{
    method,
    headers:{Authorization:"Bearer "+apiKey,...(body?{"content-type":"application/json"}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  const raw=await response.text();
  let data={};
  try{data=raw?JSON.parse(raw):{};}catch{data={raw_response:raw.slice(0,2000)};}
  if(!response.ok){
    const errorObject=data.error&&typeof data.error==="object"?data.error:{};
    const message=errorObject.message||data.message||data.msg||(typeof data.error==="string"?data.error:null)||data.raw_response||("Zhipu API HTTP "+response.status);
    const code=errorObject.code||data.code||"ZHIPU_API_ERROR";
    const details=data.details?JSON.stringify(data.details):"";
    throw new Error(code+": "+message+(details?" | details: "+details:"")+" | HTTP "+response.status);
  }
  return data;
}
function zhipuSize(ratio,quality){
  const sizes={
    "16:9":quality==="Ultra"?"1920x1080":"1280x720",
    "9:16":quality==="Ultra"?"1080x1920":"720x1280",
    "1:1":"1024x1024",
    "4:3":"1280x960",
    "3:4":"960x1280"
  };
  return sizes[ratio]||sizes["16:9"];
}
async function zhipuGenerate(request,env){
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();
  if(!prompt)return json({error:"Please enter a video prompt."},400);
  const mode=input.mode==="image"?"image":"text";
  const image=String(input.image||"").trim();
  const commaAt=image.indexOf(",");
  const imageHeader=commaAt>=0?image.slice(0,commaAt).toLowerCase():"";
  const imageBase64=commaAt>=0?image.slice(commaAt+1):"";
  const validImageHeader=["data:image/png;base64","data:image/jpeg;base64","data:image/jpg;base64","data:image/webp;base64"].includes(imageHeader);
  const validImageBase64=imageBase64.length>0&&Array.from(imageBase64).every(ch=>{const n=ch.charCodeAt(0);return (n>=65&&n<=90)||(n>=97&&n<=122)||(n>=48&&n<=57)||ch==="+"||ch==="/"||ch==="=";});
  if(mode==="image"&&(!validImageHeader||!validImageBase64))
    return json({error:"Please upload a valid PNG, JPG or WebP starting image."},400);
  if(mode==="image"&&image.length>7*1024*1024)
    return json({error:"Starting image must be 5 MB or smaller for CogVideoX-Flash."},413);
  const style=input.style&&input.style!=="Cinematic"?" Visual style: "+String(input.style).slice(0,80)+".":"";
  const camera=input.cameraMotion&&input.cameraMotion!=="Auto"?" Camera movement: "+String(input.cameraMotion).slice(0,80)+".":"";
  const fullPrompt=[prompt,style,camera].filter(Boolean).join(" ").trim();
  if(fullPrompt.length>512)return json({error:"This free video model supports prompts up to 512 characters. Shorten your prompt or remove some style/camera details."},400);
  const ratio=["16:9","9:16","1:1","4:3","3:4"].includes(input.aspectRatio)?input.aspectRatio:"16:9";
  // CogVideoX-Flash does not accept a duration parameter; omit it to avoid HTTP 400 validation errors.
  const payload={model:"cogvideox-flash",prompt:fullPrompt,size:zhipuSize(ratio,String(input.quality||"Standard")),fps:30,async:true};
  if(mode==="image")payload.image_url=image;
  try{
    const created=await zhipuApi(env,"/videos/generations","POST",payload);
    const id=created.id||created.task_id;
    const direct=created.video_result?.url||(Array.isArray(created.video_result)?created.video_result[0]?.url:null)||created.video_url||created.url;
    if(direct){
      let drive={saved:false,reason:"Google Drive is not connected."};
      if(env.DRIVE_TOKENS&&env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET&&await env.DRIVE_TOKENS.get("google_refresh_token")){
        try{drive=await saveZhipuVideoToDriveOnce(String(id||crypto.randomUUID()),direct,env);}catch(e){drive={saved:false,reason:e?.message||"Google Drive upload failed."};}
      }
      return json({status:"completed",videoUrl:direct,provider:"Zhipu AI",model:"cogvideox-flash",drive,message:"Video generated."});
    }
    if(!id)return json({error:"Zhipu accepted the request but returned no task ID.",provider:"Zhipu AI",details:created},502);
    const state=String(created.task_status||created.status||"PROCESSING").toLowerCase();
    return json({status:state,video_id:String(id),project_id:String(id),provider:"Zhipu AI",model:"cogvideox-flash",size:payload.size},202);
  }catch(error){
    const message=error?.message||"Zhipu video generation failed.";
    const unauthorized=/unauthorized|invalid api key|token|401/i.test(message);
    return json({error:message,provider:"Zhipu AI",code:unauthorized?"INVALID_API_KEY":"ZHIPU_VIDEO_ERROR",tip:unauthorized?"Check that ZHIPU_API_KEY is a valid key from the Zhipu Open Platform (open.bigmodel.cn), not a key from another provider.":"Check your Zhipu API account, CogVideoX-Flash availability and request limits."},unauthorized?401:502);
  }
}
async function saveZhipuVideoToDriveOnce(videoId,videoUrl,env){
  if(!env.DRIVE_TOKENS||!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)
    return {saved:false,reason:"Google Drive configuration is incomplete; existing Drive settings were not changed."};
  const key="zhipu_drive_saved:"+videoId;
  const existing=await env.DRIVE_TOKENS.get(key);
  if(existing){try{return JSON.parse(existing);}catch{return {saved:false,pending:true,reason:"Google Drive upload is already being processed."};}}
  await env.DRIVE_TOKENS.put(key,JSON.stringify({saved:false,pending:true}),{expirationTtl:900});
  try{
    const result=await uploadVideoToDrive(videoUrl,env);
    if(result.saved){await env.DRIVE_TOKENS.put(key,JSON.stringify(result));return result;}
    await env.DRIVE_TOKENS.delete(key);return result;
  }catch(error){await env.DRIVE_TOKENS.delete(key);return {saved:false,reason:error?.message||"Google Drive upload failed."};}
}
async function zhipuStatus(request,env){
  const url=new URL(request.url);
  const id=String(url.searchParams.get("video_id")||url.searchParams.get("project_id")||"").trim();
  if(!id||id.length>200)return json({error:"A valid Zhipu generation ID is required."},400);
  try{
    const data=await zhipuApi(env,"/async-result/"+encodeURIComponent(id));
    const rawState=String(data.task_status||data.status||"PROCESSING").toUpperCase();
    const state=rawState==="SUCCESS"||rawState==="SUCCEEDED"||rawState==="SUCCEED"?"completed":rawState==="FAIL"||rawState==="FAILED"?"failed":"processing";
    const result=data.video_result;
    const videoUrl=(Array.isArray(result)?result[0]?.url:result?.url)||data.video_url||data.url||data.result?.video||null;
    const error=data.error?.message||data.error?.detail||data.message||null;
    let drive=null;
    if(videoUrl&&state==="completed")drive=await saveZhipuVideoToDriveOnce(id,videoUrl,env);
    return json({status:state,videoUrl,video_url:videoUrl,url:videoUrl,project_id:id,error,provider:"Zhipu AI",model:"cogvideox-flash",drive});
  }catch(error){return json({error:error?.message||"Could not retrieve Zhipu video status.",provider:"Zhipu AI"},502);}
}

async function magicHourVoice(request,env){
  let input;try{input=await request.json();}catch{return json({error:"Invalid JSON."},400);}
  const text=String(input.text||"").trim();
  if(!text||text.length>700)return json({error:"Narration text is required (maximum 700 characters)."},400);
  const voiceMap={Kore:"cv-0001",Aoede:"cv-0003",Charon:"cv-0002",Fenrir:"cv-0002"};
  const language=String(input.language||"English").toLowerCase();
  const voice=voiceMap[String(input.voice||"Kore")]||"cv-0001";
  try{
    const created=await magicHourApi(env,"/v1/ai-voice-generator","POST",{
      name:"Solangi AI Video narration",
      style:{prompt:"Speak naturally and clearly in "+language+": "+text,voice_name:voice,language}
    });
    return json({status:created.status||"queued",audio_id:created.id,project_id:created.id,credits_charged:created.credits_charged??null,provider:"Magic Hour"},202);
  }catch(error){return json({error:error.message||"Magic Hour voice generation failed."},502);}
}
async function magicHourVoiceStatus(request,env){
  const url=new URL(request.url),id=String(url.searchParams.get("audio_id")||"").trim();
  if(!id||id.length>200)return json({error:"A valid audio project ID is required."},400);
  try{
    const data=await magicHourApi(env,"/v1/audio-projects/"+encodeURIComponent(id));
    const status=String(data.status||"processing").toLowerCase();
    const downloads=Array.isArray(data.downloads)?data.downloads:[];
    const first=downloads.find(x=>x?.url)||downloads.find(x=>x?.file_url);
    return json({status,audioUrl:first?.url||first?.file_url||data.audio_url||null,downloads,project_id:id,error:data.error?.message||data.error||null,credits_charged:data.credits_charged??null});
  }catch(error){return json({error:error.message||"Could not retrieve Magic Hour audio status."},502);}
}


export default {async fetch(request,env){
  const url=new URL(request.url);
  if(request.method==="OPTIONS"&&url.pathname.startsWith("/api/"))return new Response(null,{status:204,headers:{
    "access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"Content-Type","access-control-max-age":"86400"
  }});
  if(url.pathname==="/api/google/connect"&&request.method==="GET")return googleConnect(request,env);
  if(url.pathname==="/api/google/callback"&&request.method==="GET")return googleCallback(request,env);
  if(url.pathname==="/api/google/status"&&request.method==="GET")return driveStatus(env);
  if(url.pathname==="/api/assist"&&request.method==="POST")return assistPrompt(request,env);
  if(url.pathname==="/api/voice"&&request.method==="POST")return magicHourVoice(request,env);
  if(url.pathname==="/api/voice/status"&&request.method==="GET")return magicHourVoiceStatus(request,env);
  if(url.pathname==="/api/orior/check"&&request.method==="GET")return oriorKeyCheck(env);
  if(url.pathname==="/api/generate"&&request.method==="POST")return zhipuGenerate(request,env);
  if(url.pathname==="/api/status"&&request.method==="GET")return zhipuStatus(request,env);
  
  if(url.pathname.startsWith("/api/"))return json({error:"API route not found."},404);
  return env.ASSETS.fetch(request);
}};
