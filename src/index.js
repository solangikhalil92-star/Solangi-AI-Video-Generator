
async function magicHourApi(env,path,method="GET",body){
  if(!env.MAGIC_HOUR_API_KEY)throw new Error("Magic Hour API key is not configured on the Worker.");
  const response=await fetch("https://api.magichour.ai"+path,{method,headers:{
    Authorization:"Bearer "+env.MAGIC_HOUR_API_KEY,
    ...(body?{"content-type":"application/json"}:{})
  },...(body?{body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.message||data.error?.message||data.error||("Magic Hour API returned HTTP "+response.status));
  return data;
}
async function magicHourGenerate(request,env){
  let input;try{input=await request.json();}catch{return json({error:"Request body must be valid JSON."},400);}
  const prompt=String(input.prompt||"").trim();
  if(!prompt)return json({error:"Please enter a video prompt."},400);
  if(prompt.length>3000)return json({error:"Prompt must be 3000 characters or fewer."},400);
  const mode=input.mode==="image"?"image":"text";
  const seconds=numberInRange(input.duration,5,1,30);
  const ratio=["16:9","9:16","1:1"].includes(input.aspectRatio)?input.aspectRatio:"16:9";
  const style=[input.style?"Visual style: "+String(input.style).slice(0,100)+".":"",input.cameraMotion&&input.cameraMotion!=="Auto"?"Camera movement: "+String(input.cameraMotion).slice(0,100)+".":""].filter(Boolean).join(" ");
  const audio=String(input.audio||"Auto")!=="No audio";
  let imagePath="";
  if(mode==="image"){
    const dataUrl=String(input.image||"");
    const match=dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
    if(!match)return json({error:"Please upload a valid PNG, JPG or WebP image."},400);
    if(match[2].length>20*1024*1024)return json({error:"Image is too large. Please use an image under 15 MB."},413);
    const mime=match[1],ext=mime==="image/png"?"png":mime==="image/webp"?"webp":"jpg";
    let bytes;try{bytes=Uint8Array.from(atob(match[2]),c=>c.charCodeAt(0));}catch{return json({error:"The uploaded image data is invalid."},400);}
    const upload=await magicHourApi(env,"/v1/files/upload-urls","POST",{items:[{type:"image",extension:ext}]});
    const item=upload.items?.[0];
    if(!item?.upload_url||!item?.file_path)throw new Error("Magic Hour did not return an image upload URL.");
    const put=await fetch(item.upload_url,{method:"PUT",headers:{"content-type":mime},body:bytes});
    if(!put.ok)throw new Error("Magic Hour image upload failed (HTTP "+put.status+").");
    imagePath=item.file_path;
  }
  const promptFull=[prompt,style].filter(Boolean).join(" ");
  const payload={name:"Solangi AI Video Generator",model:"ltx-2.5",resolution:"480p",end_seconds:seconds,aspect_ratio:ratio,audio,style:{prompt:promptFull}};
  if(mode==="image")payload.assets={image_file_path:imagePath};
  const endpoint=mode==="image"?"/v1/image-to-video":"/v1/text-to-video";
  try{
    const created=await magicHourApi(env,endpoint,"POST",payload);
    return json({status:created.status||"queued",video_id:created.id,project_id:created.id,credits_charged:created.credits_charged??null,provider:"Magic Hour",mode},202);
  }catch(error){return json({error:error.message||"Magic Hour generation failed.",provider:"Magic Hour"},502);}
}
async function magicHourStatus(request,env){