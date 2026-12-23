import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import { createApp } from '../server/index.mjs';
import { contentHash } from '../server/storage.mjs';

// Tests must never probe an existing workstation's detector.
test.beforeEach(t=>{
  const previous=process.env.PAPER_WORKBENCH_METACHECK_URL;
  delete process.env.PAPER_WORKBENCH_METACHECK_URL;
  t.after(()=>{
    if(previous===undefined)delete process.env.PAPER_WORKBENCH_METACHECK_URL;
    else process.env.PAPER_WORKBENCH_METACHECK_URL=previous;
  });
});

// Exercise Express routing, JSON validation and serialization without a listener.
async function request(app, method, url, body, expected = 200, {signal, token}={}) {
  const chunks = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _, done) { chunks.push(chunk); done(); },
  });
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost' };
  if (token) req.headers['x-integrity-progress'] = token;
  if (body) {
    const payload = body instanceof FormData ? new Response(body) : Response.json(body);
    const data = Buffer.from(await payload.arrayBuffer());
    req.headers['content-type'] = payload.headers.get('content-type');
    req.headers['content-length'] = String(data.length);
    req.push(data);
  }
  req.complete = true;
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  signal?.addEventListener('abort', () => res.emit('close'), { once: true });
  try {
    const finished = once(res, 'finish', {signal});
    app(req, res);
    await finished;
    const message = Buffer.concat(chunks);
    const payload = message.subarray(message.indexOf('\r\n\r\n') + 4);
    assert.equal(res.statusCode, expected, `${method} ${url}: ${payload.subarray(0,200)}`);
    if (res.getHeader('content-type')==='image/png') return {bytes:payload,headers:res.getHeaders()};
    return JSON.parse(payload.toString());
  } finally {
    socket.destroy();
  }
}

const base='/api/integrity';
const title='Efficient attention mechanisms with deterministic evidence';
const feed='<feed><entry><id>http://arxiv.org/abs/2401.03333v2</id><title>'+title+'</title><author><name>Jane Doe</name></author><summary>Our experiments use 8 NVIDIA H100 GPUs.</summary></entry></feed>';
async function directory(t){
  const dataDir=await mkdtemp(join(tmpdir(),'integrity-routes-'));
  const stores=new Set();
  t.after(async()=>{
    for(const store of stores)store.close();
    await rm(dataDir,{recursive:true,force:true});
  });
  async function open(options){
    const app=await createApp({...options,dataDir});
    stores.add(app.locals.store);
    return app;
  }
  return {dataDir,open};
}

async function fixture(t,offline=false,pdfError=new Error('no PDF')){
  const {open,dataDir}=await directory(t);
  const urls=[];
  const app=await open({searchOffline:offline,download:async url=>{
    urls.push(url);
    if(url.startsWith('https://export.arxiv.org/api/query?'))return {buffer:Buffer.from(feed)};
    throw pdfError;
  },fetchImpl:async url=>{
    urls.push(String(url));
    const article={DOI:'10.1234/check',title:[title],author:[{given:'Jane',family:'Doe'}]};
    return Response.json({status:'ok',message:{items:[article]}});
  }});
  app.locals.store.data.papers.push({id:'saved',title:'Private unlisted draft',text:'Precision 90%, Recall 80%, F1 92%.\nReferences\n10.2345/ref',authors:[],tags:[],abstract:'Private summary'});
  await app.locals.store.save();
  return {app,open,dataDir,urls,post:(name,data,code)=>request(app,'POST',base+'/'+name,data,code),
    get:path=>request(app,'GET',path)};
}

test('text, private paper and capabilities stay local including when DOI identifiers are detected',async t=>{
  const {get,post,urls}=await fixture(t);
  const caps=await get(base);
  assert.equal(caps.online,true);
  for(const key of Object.keys(caps))assert.equal(typeof caps[key],'boolean');
  const answer=await post('analyze',{id:'saved'});
  assert.equal(answer.scope,'text');
  assert.equal(answer.analysis.metrics[0].mismatch,true);
  assert.deepEqual(answer.analysis.referenceDois,['10.2345/ref']);
  const snippet=await post('analyze',{text:'The batch size was 32.',configText:'batch_size: 64'});
  assert.equal(snippet.analysis.configs[0].mismatch,true);
  assert.equal(snippet.scope,'excerpt');
  await post('records',{id:'saved',consent:true},400);
  await post('records',{title:'Private title',consent:true},400);
  await post('records',{doi:'10.1234/example'},403);
  assert.deepEqual(urls,[]);
});

test('public checks bind to server search metadata, gracefully retain the abstract when PDF retrieval fails',async t=>{
  const {urls,get,post}=await fixture(t);
  const {papers:[p]}=await get('/api/search?source=arxiv&q=attention');
  const source={id:p.searchScoreId,revision:p.impactRevision};
  const result=await post('analyze',source);
  assert.equal(result.scope,'abstract');
  assert.equal(result.analysis.signals.length,7);
  assert.equal(urls.length,1);
  await post('records',{...source,revision:'different',consent:true},409);
  await post('records',{...source,title:'forged',consent:true},400);
  assert.equal(urls.length,1);
  const records=await post('records',{...source,consent:true});
  assert.equal(records.target.doi,'10.1234/check');
  assert.equal(new URL(urls[1]).searchParams.get('query.title'),title);
  const incomplete=await post('analyze',{...source,pdf:true});
  assert.equal(incomplete.scope,'abstract');
  assert.equal(incomplete.pdfIssue,'missing');
  assert.equal(incomplete.figures,undefined);
  assert.equal(urls.at(-1),'https://arxiv.org/pdf/2401.03333v2');
});

test('PDF download errors are distinct from a lost workbench, with no host details in the response',async t=>{
  for(const [fields,reason] of [[{code:'SOURCE_ADDRESS_BLOCKED'},'address-blocked'],[{code:'SOURCE_DNS'},'dns'],
    [{status:504},'timeout'],[{status:413},'too-large']]){
    const {post,urls}=await fixture(t,false,Object.assign(new Error('sensitive network details'),fields));
    const result=await post('analyze',{arxivId:'2401.03333v2',pdf:true});
    assert.equal(result.pdfIssue,'missing');
    assert.equal(result.pdfReason,reason);
    assert.doesNotMatch(JSON.stringify(result),/sensitive/);
    assert.deepEqual(urls,['https://arxiv.org/pdf/2401.03333v2']);
  }
});

test('integrity endpoints reject invalid input, options and arbitrary fetch destinations',async t=>{
  const {post,urls}=await fixture(t);
  for(const input of [{},{arxivId:'../example',pdf:true},{arxivId:'2401.03333?key=abc',pdf:true},
    {id:'saved',text:'content'},{text:'x',ai:true},{text:'x',elies:true},{text:'x',metacheck:true},
    {id:'saved',pdf:true,paperdiff:true},{id:'saved',pdf:true,url:'https://example.org/'},
    {text:'x'.repeat(60001)},{text:'hi',pdf:'yes'}])await post('analyze',input,400);
  for(const input of [{doi:'http://example.org/'},{referenceDois:Array(13).fill('10.1234/do')},
    {referenceDois:[{}]},{doi:'10.1234/check',refIntegrity:1},{arxivId:'2401.03333',doi:'10.1234/check'}])
    await post('records',{...input,consent:true},400);
  await post('binary',{p:10,n:10,acc:80,sens:.8,spec:.8,eps:.01},400);
  assert.deepEqual(urls,[]);
});

test('a changed PDF cannot be mixed with old extracted text or sent to a tool',async t=>{
  const {app,dataDir,post,urls}=await fixture(t);
  Object.assign(app.locals.store.paper('saved'),{filePath:'changed.pdf',sourcePdfRevision:'0'.repeat(64)});
  await writeFile(join(dataDir,'changed.pdf'),'%PDF-1.5 updated');
  await post('analyze',{id:'saved',pdf:true,metacheck:true},409);
  assert.deepEqual(urls,[]);
});

test('a local PDF still returns full text and the correct page count while the registries are offline',async t=>{
  const {app,open,dataDir,urls}=await fixture(t,true);
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Offline testing of reproducible experiments with publicly available code.');
  pdf.addPage().drawText('The reported batch size was 16.');
  await writeFile(join(dataDir,'fixture.pdf'),await pdf.save());
  Object.assign(app.locals.store.paper('saved'),{filePath:'fixture.pdf',metadataOnly:true});
  await app.locals.store.save();
  app.locals.store.close();
  const reopened=await open({searchOffline:true,fetchImpl:async url=>{urls.push(url);throw Error('offline');}});
  const result=await request(reopened,'POST',base+'/analyze',{id:'saved',pdf:true});
  assert.equal(result.scope,'text');
  assert.equal(result.pageCount,2);
  assert.equal(result.pdfIssue,undefined);
  assert.equal(result.figures.status,'empty');
  assert.deepEqual(urls,[]);
});

test('offline preview refuses public downloads and records while local checks remain available',async t=>{
  const {get,post,urls}=await fixture(t,true);
  assert.equal((await get(base)).online,false);
  await post('records',{doi:'10.1234/check',consent:true},503);
  await post('analyze',{arxivId:'2401.03333',pdf:true},503);
  assert.equal((await post('analyze',{text:'Private passage'})).scope,'excerpt');
  assert.deepEqual(urls,[]);
});

async function samplePdf(withImage=false){
  const pdf=await PDFDocument.create();
  const page=pdf.addPage();
  page.drawText('A reproducible training procedure with total batch size of 32.');
  if(withImage){
    const canvas=createCanvas(120,100), ctx=canvas.getContext('2d');
    ctx.fillStyle='white';ctx.fillRect(0,0,120,100);
    ctx.fillStyle='blue';ctx.fillRect(0,0,36,100);
    ctx.fillStyle='red';ctx.fillRect(70,50,20,20);
    const png=await pdf.embedPng(canvas.toBuffer('image/png'));
    page.drawImage(png,{x:10,y:120,width:120,height:100});
  }
  return Buffer.from(await pdf.save());
}

function upload(pdf,options={}){
  const data=new FormData();
  if(pdf)data.append('file',new Blob([pdf],{type:'application/pdf'}),'private-file.pdf');
  data.append('options',typeof options==='string'?options:JSON.stringify(options));
  return data;
}

test('one-off PDF checks accept multipart files offline, compare config and leave the library untouched',async t=>{
  const {app,dataDir,post,urls}=await fixture(t,true);
  const initial=structuredClone(app.locals.store.data.papers);
  const contents=await readdir(dataDir);
  const bytes=await samplePdf();
  const checked=await post('file',upload(bytes,{configText:'batch_size: 16'}));
  assert.equal(checked.pdfSource,'file');
  assert.equal(checked.scope,'text');
  assert.equal(checked.pageCount,1);
  assert.deepEqual(checked.analysis.configs,[{key:'batch_size',paper:'32',code:'16',mismatch:true}]);
  assert.doesNotMatch(JSON.stringify(checked),/private-file|Private unlisted draft/);
  for(const invalid of [upload(null),upload(bytes.subarray(0,50)),upload(bytes,'{invalid'),
      upload(bytes,{id:'saved'}),upload(bytes,{arxivId:'2401.03333v2'}),upload(bytes,{text:'override'}),
      upload(bytes,{paperdiff:true}),upload(bytes,{ai:'false'}),upload(bytes,{url:'https://example.org/file.pdf'})]){
    await post('file',invalid,400);
  }
  const two=upload(bytes);
  two.append('file',new Blob([bytes]),'extra.pdf');
  await post('file',two,400);
  assert.deepEqual(app.locals.store.data.papers,initial);
  assert.deepEqual(await readdir(dataDir),contents);
  assert.deepEqual(urls,[]);
});

test('versioned arXiv checks survive an offline restart, without another download or an import',async t=>{
  const {open}=await directory(t);
  const bytes=await samplePdf();
  const download=t.mock.fn(async()=>({buffer:bytes}));
  const fetchImpl=t.mock.fn(()=>{throw new Error('unexpected network call');});
  const online=await open({download,fetchImpl});
  const source={arxivId:'2401.03333v2',pdf:true};
  const check=(app,arxivId=source.arxivId,code)=>request(app,'POST',base+'/analyze',{...source,arxivId},code);
  const first=await check(online);
  assert.equal(first.pdfSource,'arxiv');
  assert.equal(first.scope,'text');
  assert.equal(download.mock.calls[0].arguments[0],'https://arxiv.org/pdf/2401.03333v2');
  assert.equal((await check(online)).pdfSource,'cache');
  online.locals.store.close();
  const offline=await open({download,fetchImpl,searchOffline:true});
  const cached=await check(offline);
  assert.equal(cached.pdfSource,'cache');
  assert.deepEqual(cached.analysis,first.analysis);
  for(const id of ['2401.03333','2401.03333v1','2401.03333v3'])await check(offline,id,503);
  assert.equal(download.mock.callCount(),1);
  assert.equal(fetchImpl.mock.callCount(),0);
  assert.deepEqual(offline.locals.store.data.papers,[]);
});

test('a progress token tracks one job and is cleaned up when the client disconnects',async t=>{
  const {open}=await directory(t);
  const started=Promise.withResolvers();
  const download=t.mock.fn(async(_url,{onProgress,signal})=>{
    onProgress(20,75);
    started.resolve(signal);
    await once(signal,'abort');
    signal.throwIfAborted();
  });
  const app=await open({download});
  const source={arxivId:'2401.03333v2',pdf:true};
  const token='01234567-89ab-cdef-0123-456789abcdef';
  const progress=()=>request(app,'GET',base+'/progress/'+token);
  await request(app,'POST',base+'/analyze',source,400,{token:'bad'});
  const controller=new AbortController();
  const pending=request(app,'POST',base+'/analyze',source,200,{token,signal:controller.signal});
  const signal=await started.promise;
  assert.deepEqual(await progress(),{stage:'download',bytes:20,total:75});
  await request(app,'POST',base+'/analyze',source,400,{token});
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.ok(signal.aborted);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await progress(),{stage:'pending'});
  assert.equal(download.mock.callCount(),1);
});

test('image previews are private and verification requires consent for the exact displayed bytes',async t=>{
  const previous=process.env;
  process.env={...previous,PAPER_WORKBENCH_OPENAI_VERIFY_KEY:'fixture-only'};
  t.after(()=>{process.env=previous;});
  const {open}=await directory(t);
  const fetchImpl=t.mock.fn(()=>Response.json({object:'content_provenance_check',
    results:[{type:'synthid',outcome:'not_detected'}]}));
  const app=await open({fetchImpl});
  const report=await request(app,'POST',base+'/file',upload(await samplePdf(true)));
  const previews=report.figures.previews;
  assert.equal(previews.length,1);
  assert.deepEqual(Object.keys(previews[0]).sort(),['id','label']);
  const id=previews[0].id;
  const url=base+'/images/'+id;
  const {bytes,headers}=await request(app,'GET',url);
  assert.equal(headers['cache-control'],'private, no-store');
  assert.equal(headers['cross-origin-resource-policy'],'same-origin');
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const body={provider:'openai',id,consent:true};
  const verify=(patch,status)=>request(app,'POST',base+'/verify',{...body,...patch},status);
  await verify({consent:false},403);
  await verify({consent:undefined},403);
  await verify({provider:'anywhere'},400);
  await verify({bytes:'forged'},400);
  await verify({id:'stale'},410);
  const offline=await open({fetchImpl,searchOffline:true});
  await request(offline,'POST',base+'/verify',body,503);
  await request(offline,'GET',url,undefined,410);
  assert.equal(fetchImpl.mock.callCount(),0);
  const result=await verify({},200);
  assert.equal(result.status,'ok');
  assert.deepEqual(result.signals,[{type:'synthid',outcome:'not_detected'}]);
  const [endpoint,options]=fetchImpl.mock.calls[0].arguments;
  assert.equal(endpoint,'https://api.openai.com/v1/content_provenance_checks');
  assert.deepEqual([...options.body.keys()],['file']);
  assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()),bytes);
  const afterExpiry=Date.now()+31*60*1000;
  t.mock.method(Date,'now',()=>afterExpiry);
  await request(app,'GET',url,undefined,410);
  await verify({},410);
  assert.equal(fetchImpl.mock.callCount(),1);
});

test('one PDF run exposes a temporary text preview, keeps plain progress private and removes it on completion',async t=>{
  const {app,urls}=await fixture(t,true);
  const token='86623b75-47d3-4e6f-ba51-6f0c541bf4ae';
  const pdf=await PDFDocument.create();
  const page=pdf.addPage();
  page.drawText('Our batch size was 16. AP increased from 40.0 to 42.5 by 2.5 points.',{x:22,y:680,size:12});
  const data=upload(Buffer.from(await pdf.save()));
  const path=base+'/progress/'+token;
  const read=()=>request(app,'GET',path+'?preview=1');
  let finished=false;
  const result=request(app,'POST',base+'/file',data,200,{token}).finally(()=>{finished=true;});
  let p;
  for(let i=0;i<200&&!finished;i++){
    p=await read();
    if(p.preview)break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.equal(p?.preview?.scope,'text');
  assert.equal(p.preview.analysis.deltas[0].expected,2.5);
  assert.equal(p.preview.analysis.signals.find(x=>x.key==='setup').key,'setup');
  assert.equal(p.preview.figures,undefined);
  assert.equal((await request(app,'GET',path)).preview,undefined);
  const full=await result;
  assert.deepEqual(full.analysis,p.preview.analysis);
  assert.equal(full.figures.status,'empty');
  assert.deepEqual(await read(),{stage:'pending'});
  assert.deepEqual(urls,[]);
});

test('temporary PDF runs local Metacheck only on selection and preserves text after a converter outage',async t=>{
  const endpoint='http://127.0.0.1:3838/api/';
  process.env.PAPER_WORKBENCH_METACHECK_URL=endpoint+'check';
  const bytes=await samplePdf();
  const calls=[];
  let local=true;
  const {open}=await directory(t);
  const app=await open({searchOffline:true,fetchImpl:async(url,options)=>{
    calls.push({url,body:options.body});
    if(url===endpoint+'health')return Response.json({status:'ok',local,grobid:local?'local':'remote',convert_backup:'none'});
    return Response.json({modules:[{module:'stat_check',summary_text:'One test.'},{module:'ethics_check',summary_text:'Error running module'}]});
  }});
  const run=options=>request(app,'POST',base+'/file',upload(bytes,options));
  assert.equal((await run({})).metacheck,undefined);
  assert.equal(calls.length,0);
  assert.equal((await request(app,'GET',base)).metacheck,true);
  const report=await run({metacheck:true});
  assert.deepEqual(report.metacheck,{status:'ok',checks:[{key:'stat_check',detail:'One test.'}]});
  assert.deepEqual(calls.map(c=>c.url),['health','health','check'].map(p=>endpoint+p));
  assert.equal(calls[2].body.get('file').name,'paper.pdf');
  assert.deepEqual(Buffer.from(await calls[2].body.get('file').arrayBuffer()),bytes);
  local=false;
  const partial=await run({metacheck:true});
  assert.equal(partial.metacheck.status,'unavailable');
  assert.equal(partial.scope,'text');
  assert.equal((await request(app,'GET',base)).metacheck,false);
  assert.deepEqual(calls.slice(3).map(c=>c.url),[endpoint+'health',endpoint+'health']);
});


test('stored reports reject in-place metadata repairs, source replacements and deleted papers during a check',async t=>{
  const {dataDir,open}=await directory(t);
  const endpoint='http://127.0.0.1:3838/api/';
  process.env.PAPER_WORKBENCH_METACHECK_URL=endpoint+'check';
  const filePath='fixture.pdf';
  const bytes=await samplePdf(true);
  let mutate;
  const app=await open({searchOffline:true,fetchImpl:async url=>{
    if(url===endpoint+'health')return Response.json({status:'ok',bibr:false,local:true,grobid:'local',convert_backup:'none'});
    await mutate();
    return Response.json({modules:[{module:'stat_check',summary_text:'One test.'}]});
  }});
  const store=app.locals.store;
  const paper={id:'saved',source:'pdf',filePath,title:'Original',text:'Stored evidence',abstract:'Initial abstract',
    sourcePdfRevision:contentHash(bytes),pageCount:1};
  await writeFile(join(dataDir,filePath),bytes);
  store.data.papers.push(paper);
  await store.save();
  const token='97734b75-47d3-4e6f-ba51-6f0c541bf4ae';
  async function run(change,status){
    mutate=async()=>{await change();await store.save();};
    const report=await request(app,'POST',base+'/analyze',{id:paper.id,pdf:true,metacheck:true},status,{token});
    assert.deepEqual(await request(app,'GET',base+'/progress/'+token+'?preview=1'),{stage:'pending'});
    if(status===409)assert.doesNotMatch(JSON.stringify(report),/Initial abstract|One test|Stored evidence|previews/);
    return report;
  }
  const same=await run(()=>{paper.favorite=true;},200);
  assert.equal(same.metacheck.status,'ok');
  assert.equal(same.figures.previews.length,1);
  await run(()=>{paper.abstract='Repaired abstract';},409);
  await run(()=>{paper.title='Corrected title';},409);
  await run(()=>writeFile(join(dataDir,filePath),'%PDF-1.5 replaced'),409);
  await writeFile(join(dataDir,filePath),bytes);
  await run(()=>{store.data.papers[0]=structuredClone(paper);},409);
  await run(()=>{store.data.papers=[];},409);
});
