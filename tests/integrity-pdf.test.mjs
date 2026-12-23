import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { completePdf, maxPdf, publicPdf, publicPdfCache } from '../server/integrity-pdf.mjs';

const id='2401.03333v2';
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'integrity-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Temporary cache test');
  return {root,dir:join(root,'integrity-arxiv'),cache:publicPdfCache(root),bytes:Buffer.from(await pdf.save())};
}

test('only complete versioned PDFs enter the private cache and damaged entries are ignored',async t=>{
  const {dir,cache,bytes}=await fixture(t);
  const partial=bytes.subarray(0,-8);
  assert.ok(!completePdf(partial));
  assert.equal(await cache.put(id,partial),false);
  assert.equal(await cache.put('2401.03333',bytes),false);
  assert.equal(await cache.put('../2401.03333v2',bytes),false);
  assert.equal(await cache.put(id,bytes),true);
  const files=await readdir(dir);
  assert.equal(files.length,1);
  const file=join(dir,files[0]);
  if(process.platform!=='win32')assert.equal((await stat(file)).mode & 0o077,0);
  await writeFile(file,partial);
  assert.equal(await cache.get(id),undefined);
});

test('cache reads tolerate subsecond clock skew but never renew the original 24-hour lifetime',async t=>{
  const {root,dir,cache,bytes}=await fixture(t);
  await cache.put(id,bytes);
  const file=join(dir,(await readdir(dir))[0]);
  const start=Math.floor(Date.now()/1000);
  await utimes(file,start,start+0.5);
  const clock=t.mock.method(Date,'now',()=>start*1000);
  assert.deepEqual(await cache.get(id),bytes);
  clock.mock.mockImplementation(()=>start*1000+86_400_000);
  assert.deepEqual(await publicPdfCache(root).get(id),bytes);
  clock.mock.mockImplementation(()=>start*1000+86_401_000);
  assert.equal(await cache.get(id),undefined);
  assert.deepEqual(await readdir(dir),[]);
});

test('public downloads keep the exact version, byte limit, no redirects and cancellation signal',async t=>{
  const {bytes}=await fixture(t);
  const onProgress=t.mock.fn();
  const download=t.mock.fn(async(_url,options)=>{
    options.onProgress(bytes.length,bytes.length);
    return {buffer:bytes};
  });
  const fallback=t.mock.fn();
  const signal=new AbortController().signal;
  for(const bad of ['../'+id,id+'?file=other','https://example.org/'+id]){
    await assert.rejects(publicPdf(bad,download,fallback,signal,onProgress),{status:400});
  }
  assert.deepEqual(await publicPdf(id,download,fallback,signal,onProgress),bytes);
  assert.equal(download.mock.callCount(),1);
  const [url,options]=download.mock.calls[0].arguments;
  assert.equal(url,'https://arxiv.org/pdf/'+id);
  assert.equal(options.maxBytes,maxPdf);
  assert.equal(options.redirects,0);
  assert.equal(options.signal.aborted,false);
  assert.deepEqual(onProgress.mock.calls[0].arguments,[bytes.length,bytes.length]);
  assert.equal(fallback.mock.callCount(),0);
});

test('an idle download stops early, an advancing download resets its deadline, and cancellation propagates',async()=>{
  const stalled=(_, {signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  const abort=new AbortController();
  await assert.rejects(publicPdf(id,stalled,null,abort.signal,null,25),{status:504});
  const advancing=async(_, {signal,onProgress})=>{
    for(let i=1;i<=4;i++){
      await new Promise(done=>setTimeout(done,30));
      signal.throwIfAborted();
      onProgress(i,4);
    }
    return {buffer:Buffer.from('done')};
  };
  assert.equal(String(await publicPdf(id,advancing,null,abort.signal,null,100)),'done');
  const pending=publicPdf(id,stalled,null,abort.signal,null);
  abort.abort();
  await assert.rejects(pending,{name:'AbortError'});
});
