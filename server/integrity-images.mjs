import { randomUUID } from 'node:crypto';
import { ApiError } from './network.mjs';
import { verifyImage } from './integrity-provenance.mjs';

// An opaque handle binds the displayed preview to exactly the bytes submitted.
// These crops are never saved in the library, a report, or an external upload log.
export function integrityImages(app,{wrap,searchOffline,fetchImpl}){
  const images=new Map(), maxBytes=48*1024*1024;
  let used=0,running=0;
  function remove(id){
    const crop=images.get(id);
    if(crop){used-=crop.bytes.length;clearTimeout(crop.timer);images.delete(id);}
  }
  function get(id){
    const value=images.get(id);
    if(!value||value.expires<=Date.now()){
      remove(id);
      throw new ApiError('Image expired. Repeat the PDF check.',410);
    }
    return value;
  }
  app.get('/api/integrity/images/:id',wrap(async(req,res)=>{
    const image=get(req.params.id);
    res.set({'Cache-Control':'private, no-store','Content-Type':image.mime,'Cross-Origin-Resource-Policy':'same-origin'});
    res.send(image.bytes);
  }));
  app.post('/api/integrity/verify',wrap(async(req,res)=>{
    const body=req.body;
    if(searchOffline)throw new ApiError('Offline workspace.',503);
    if(body?.consent!==true)throw new ApiError('Select one image and confirm sharing.',403);
    if(!['openai','google'].includes(body.provider)||typeof body.id!=='string'||
       Object.keys(body).some(k=>!['provider','id','consent'].includes(k)))throw new ApiError('Invalid image request.');
    const crop=get(body.id);
    if(running>=2)throw new ApiError('Other checks are running.',429);
    running++;
    const controller=new AbortController();
    const close=()=>controller.abort();
    res.once('close',close);
    try{
      const result=await verifyImage({provider:body.provider,bytes:crop.bytes,mime:crop.mime,signal:controller.signal,fetchImpl});
      if(!controller.signal.aborted)res.json({...result,checkedAt:new Date().toISOString()});
    }finally{running--;res.off('close',close);}
  }));
  return crops=>crops.slice(0,24).map(({label,png})=>{
    const bytes=Buffer.from(png);
    const id=randomUUID(),ttl=30*60*1000;
    while(images.size&&(images.size>=120||used+bytes.length>maxBytes))remove(images.keys().next().value);
    used+=bytes.length;
    images.set(id,{bytes,mime:'image/png',expires:Date.now()+ttl,timer:setTimeout(()=>remove(id),ttl).unref()});
    return {label,id};
  });
}
