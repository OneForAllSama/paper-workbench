import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStoredPdf } from './stored-pdf.mjs';
import { arxivId } from './ingest.mjs';
import { ApiError, hasConfiguredProxy, secureDownload } from './network.mjs';

export const maxPdf=25*1024*1024;
const maxAge=24*3600*1000;
const budget=128*1024*1024;
const name=id=>createHash('sha256').update(id).digest('hex')+'.pdf';
const versioned=id=>/v\d+$/i.test(id)&&arxivId('https://arxiv.org/abs/'+id)===id;
export const completePdf=b=>Buffer.isBuffer(b)&&b.length<=maxPdf&&b.subarray(0,1024).includes('%PDF-')&&b.subarray(-4096).includes('%%EOF');

// Only versioned public arXiv responses enter this bounded, private cache.
// User-selected files and library PDFs are never written here.
export function publicPdfCache(root){
  const dir=join(root,'integrity-arxiv');
  async function clean(){
    await mkdir(dir,{mode:0o700,recursive:true});
    const info=await lstat(dir);
    if(!info.isDirectory()||info.isSymbolicLink())throw Error('Invalid cache directory');
    const files=[];
    for(const file of await readdir(dir)){
      if(!/^[a-f0-9]{64}\.pdf$/.test(file))continue;
      const path=join(dir,file),stat=await lstat(path).catch(()=>null);
      if(stat?.isFile()&&stat.nlink===1)files.push({path,size:stat.size,time:stat.mtimeMs});
    }
    let size=0;
    const now=Date.now();
    for(const file of files.sort((a,b)=>b.time-a.time)){
      if(now-file.time>=maxAge||file.time>now+1000||file.size>maxPdf||size+file.size>budget)
        await unlink(file.path).catch(()=>{});
      else size+=file.size;
    }
  }
  return {
    async get(id){
      if(!versioned(id))return;
      try{
        await clean();
        const filePath=name(id);
        const stat=await lstat(join(dir,filePath));
        if(!stat.isFile()||stat.nlink!==1||Date.now()-stat.mtimeMs>=maxAge)return;
        const bytes=await readStoredPdf({filePath},dir);
        if(completePdf(bytes))return bytes;
      }catch{/* Optional cache miss. */}
    },
    async put(id,bytes){
      if(!versioned(id)||!completePdf(bytes))return false;
      let temp;
      try{
        await clean();
        temp=join(dir,randomUUID()+'.part');
        await writeFile(temp,bytes,{flag:'wx',mode:0o600});
        await rename(temp,join(dir,name(id)));
        await clean();
        return true;
      }catch{
        if(temp)await unlink(temp).catch(()=>{});
        return false;
      }
    },
  };
}

export async function publicPdf(id,download,fetchImpl,signal,onProgress,stallMs=45000){
  const idle=new AbortController();
  const combined=AbortSignal.any([signal,idle.signal]);
  let timer;
  function reset(){
    clearTimeout(timer);
    timer=setTimeout(()=>idle.abort(),stallMs);
  }
  reset();
  try {
    return await readPublicPdf(id,download,fetchImpl,combined,(bytes,total)=>{
      reset();
      onProgress?.(bytes,total);
    });
  } catch (error) {
    signal.throwIfAborted();
    if(idle.signal.aborted)throw new ApiError('PDF transfer stalled.',504);
    throw error;
  } finally {clearTimeout(timer);}
}

async function readPublicPdf(id,download,fetchImpl,signal,onProgress){
  if(arxivId('https://arxiv.org/abs/'+id)!==id)throw new ApiError('Invalid arXiv identifier.');
  const url='https://arxiv.org/pdf/'+id;
  // Support slow transfers that are still making progress. A stalled source
  // should not leave the reader waiting for the entire download budget.
  const timeout=900000;
  const deadline=Date.now()+timeout;
  try{
    return (await download(url,{maxBytes:maxPdf,redirects:0,timeout,onProgress,signal})).buffer;
  }catch(error){
    // Never retry a private/mixed address or an arbitrary URL via a proxy.
    if(download!==secureDownload||error.code!=='SOURCE_DNS'||!hasConfiguredProxy(url))throw error;
  }
  const remaining=deadline-Date.now();
  if(remaining<=0)throw new ApiError('PDF request timed out.',504);
  const response=await fetchImpl(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(remaining)]),
    headers:{accept:'application/pdf','user-agent':'PaperWorkbench/0.1','accept-encoding':'identity'}});
  const total=Number(response.headers.get('content-length'))||0;
  if(response.status!==200||response.redirected||!response.body||total>maxPdf){
    await response.body?.cancel().catch(()=>{});
    throw new ApiError('PDF unavailable.',total>maxPdf?413:502);
  }
  let size=0;
  const chunks=[];
  for await (const chunk of response.body){
    size+=chunk.length;
    if(size>maxPdf)throw new ApiError('PDF too large.',413);
    chunks.push(chunk);
    onProgress(size,total);
  }
  return Buffer.concat(chunks);
}
