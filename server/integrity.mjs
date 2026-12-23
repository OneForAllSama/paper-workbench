import { ApiError, modelFetch, secureDownload } from './network.mjs';
import { arxivId, parsePdf } from './ingest.mjs';
import { annotationSourceFingerprint, annotationSourceState } from './annotation-source.mjs';
import { pdfRevision } from './figures.mjs';
import { contentHash } from './storage.mjs';
import { readStoredPdf } from './stored-pdf.mjs';
import { analyzeText } from './integrity-text.mjs';
import { runMetacheck, metacheckReady, checkBinary, hasMlscorecheck } from './integrity-experiment.mjs';
import { checkRecords, normalizeDoi } from './integrity-registry.mjs';
import { hasPaperdiff, checkPaperdiff } from './integrity-paperdiff.mjs';
import { checkFigures, figureCapabilities } from './integrity-figures.mjs';
import { checkReportedBinary } from './integrity-binary-evidence.mjs';

import multer from 'multer';
import { maxPdf, completePdf, publicPdf, publicPdfCache } from './integrity-pdf.mjs';
import { integrityImages } from './integrity-images.mjs';
import { provenanceCapabilities } from './integrity-provenance.mjs';
const validId = value => typeof value === 'string' && value.length <= 90 && value.length > 0 &&
  arxivId('https://arxiv.org/abs/' + value) === value;
function validate(body, strings, booleans = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('Expected JSON object.');
  for (const [name, value] of Object.entries(body)) {
    if (booleans.includes(name) && typeof value === 'boolean') continue;
    if (Object.hasOwn(strings, name) && typeof value === 'string' && value.trim() && value.length <= strings[name]) continue;
    throw new ApiError('Invalid integrity check parameters.');
  }
}

// The SQLite store also has a mutable in-memory row. Metadata repair and figure
// edits can change it in place. Ignore unrelated edits such as favorites and notes.
function localInputs(paper, pdf) {
  return JSON.stringify([paper.title, paper.authors, paper.abstract, paper.abstractIsExcerpt,
    paper.metadataOnly, paper.extractionTruncated, paper.pageCount, paper.pdfRevision, annotationSourceFingerprint(paper),
    pdf && paper.figures]);
}

export function registerIntegrity(app, {store, wrap, getSearchPaper, paperById, searchOffline,
  fetchImpl = modelFetch, download = secureDownload}) {
  let analyses = 0, queries = 0;
  const cache=publicPdfCache(store.directory);
  const keepImages=integrityImages(app,{wrap,searchOffline,fetchImpl});
  const progress=new Map();
  app.get('/api/integrity/progress/:token',(req,res)=>{
    const entry=progress.get(req.params.token);
    if(!entry)return res.json({stage:'pending'});
    const {preview,...state}=entry;
    // Never include passages in ordinary heartbeats. The live preview is
    // scoped to the random job handle and discarded when the request ends.
    res.json(req.query.preview==='1'&&preview ? {...state,preview} : state);
  });
  const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:maxPdf,files:1,fields:1,fieldSize:128*1024}});
  function resolve(body) {
    if (body.arxivId) {
      if (!validId(body.arxivId) || body.id || body.revision) throw new ApiError('Invalid arXiv ID.');
      return {arxivId:body.arxivId,remote:true};
    }
    if (body.id?.startsWith('arxiv:')) {
      const entry = body.revision && getSearchPaper(body.id,body.revision);
      if (!entry || !validId(entry.arxivId) || entry.id !== body.id)
        throw new ApiError('Search result expired. Repeat your search.',409);
      return entry;
    }
    if (body.revision) throw new ApiError('Invalid source.');
    return null;
  }
  function route(path, run, ...middleware) {
    app.post('/api/integrity/'+path,...middleware,wrap(async(req,res)=>{
      const token=req.get('x-integrity-progress');
      if(token&&(!/^[a-f0-9-]{36}$/.test(token)||progress.has(token)))throw new ApiError('Invalid progress token.');
      const update=(stage,bytes=0,total=0,preview)=>{
        if(token)progress.set(token,{stage,bytes,total,preview:preview??progress.get(token)?.preview});
      };
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close',close);
      try {
        const result = await run(req.body,controller.signal,update,req.file?.buffer);
        if (!controller.signal.aborted) res.json({...result,checkedAt:new Date().toISOString()});
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally { if(token)progress.delete(token);res.off('close',close); }
    }));
  }
  app.get('/api/integrity',wrap(async(_req,res)=>{
    const auth=provenanceCapabilities();
    res.json({online:!searchOffline,upload:true,progress:true,liveEvidence:true,
      openai:!searchOffline&&auth.openai,google:!searchOffline&&auth.google,
      binary:hasMlscorecheck(),paperdiff:hasPaperdiff(),metacheck:await metacheckReady({fetchImpl}),...figureCapabilities()});
  }));
  route('binary',async(body,signal)=>{
    const keys=['p','n','acc','sens','spec','eps'];
    if (!body || Object.keys(body).length!==keys.length || keys.some(k=>!Number.isFinite(body[k])) ||
      ![body.p,body.n].every(n=>Number.isSafeInteger(n)&&n>0) || body.p+body.n>1000000 ||
      [body.acc,body.sens,body.spec,body.eps].some(x=>x<0||x>1) || body.eps>0.05) throw new ApiError('Invalid binary test set or scores.');
    return checkBinary({...body,signal});
  });
  route('records',async (input,signal)=>{
    if (searchOffline) throw new ApiError('Offline workspace.',503);
    const {referenceDois=[],...body}=input||{};
    validate(body,{id:128,revision:128,doi:256,arxivId:90},['consent','refIntegrity']);
    if (body.consent !== true) throw new ApiError('Confirm online identifier lookup.',403);
    if (!Array.isArray(referenceDois) || referenceDois.length>12 ||
        referenceDois.some(d=>typeof d!=='string'||d.length>256||!normalizeDoi(d)) ||
        (body.doi && !normalizeDoi(body.doi))) throw new ApiError('Invalid DOI list.');
    const source = resolve(body);
    if ((body.id && !source) || (body.doi && source) || (!body.doi && !source && !referenceDois.length))
      throw new ApiError('Select a public result or provide DOI identifiers.');
    if (queries >= 3) throw new ApiError('Other checks are still running.',429);
    queries++;
    try {
      return await checkRecords({doi:body.doi,arxivId:source?.arxivId,title:source?.title,
        authors:source?.authors,referenceDois,refIntegrity:body.refIntegrity===true,signal,fetchImpl});
    } finally {queries--;}
  });
  route('analyze',analyze);
  route('file',async (fields,signal,update,bytes)=>{
    if(!completePdf(bytes)||typeof fields?.options!=='string'||Object.keys(fields).length!==1)
      throw new ApiError('Provide one complete PDF and its options.');
    let options;
    try{options=JSON.parse(fields.options);}catch{throw new ApiError('Invalid check options.');}
    validate(options,{configText:24000},['ai','elies','metacheck','paperdiff']);
    return analyze({...options,pdf:true},signal,update,bytes);
  },upload.single('file'));
  async function analyze(body,signal,update,uploaded){
    validate(body,{id:128,revision:128,arxivId:90,text:60000,configText:24000},['pdf','ai','elies','metacheck','paperdiff','checkMetrics']);
    if ([body.id,body.arxivId,body.text,uploaded].filter(Boolean).length!==1 ||
        (body.paperdiff && (!body.pdf||!body.configText)) || (body.text && body.pdf) || (!body.pdf && (body.ai||body.elies||body.metacheck||body.arxivId)))
      throw new ApiError('Select a single suitable source.');
    const remote=resolve(body);
    const local=body.id&&!remote?paperById(body.id):null;
    if (body.pdf && analyses>=2) throw new ApiError('Other analyses are still running.',429);
    if (body.pdf) analyses++;
    try {
      const paper=remote||local||{};
      const inputs=local && localInputs(local,body.pdf);
      const originalText=local?.text;
      const changed=()=>new ApiError('Paper changed during the check.',409);
      function assertCurrent(){
        if(local && (store.paper(body.id)!==local || local.text!==originalText || localInputs(local,body.pdf)!==inputs))
          throw changed();
      }
      let text=local&&!local.metadataOnly ? local.text : body.text;
      let pdfBytes,parsed,pdfIssue,pdfReason,pdfSource,sourceHash,previews,figures=[];
      if (body.pdf) {
        try {
          update('loading');
          if(uploaded){
            pdfBytes=uploaded;pdfSource='file';
          }else if(remote){
            pdfBytes=await cache.get(remote.arxivId);
            if(pdfBytes)pdfSource='cache';
            else{
              if(searchOffline)throw new ApiError('Offline workspace.',503);
              update('download');
              pdfBytes=await publicPdf(remote.arxivId,download,fetchImpl,signal,(n,total)=>update('download',n,total));
              pdfSource='arxiv';
            }
          }else{
            pdfBytes=await readStoredPdf(local,store.directory);pdfSource='library';
          }
          if(!pdfBytes||pdfBytes.length>maxPdf||!pdfBytes.subarray(0,1024).includes('%PDF-'))throw Error();
          if(pdfSource==='arxiv'&&!completePdf(pdfBytes))throw Error();
        } catch (err) {
          if(searchOffline&&remote)throw err;
          pdfBytes=undefined;pdfSource=undefined;
          pdfIssue='missing';
          if (remote) pdfReason=err?.code==='SOURCE_ADDRESS_BLOCKED'?'address-blocked':
            err?.code==='SOURCE_DNS'?'dns':err?.status===413?'too-large':
            err?.status===504||err?.name==='TimeoutError'?'timeout':'unavailable';
        }
        signal.throwIfAborted();
        if (local && pdfBytes) {
          assertCurrent();
          sourceHash=contentHash(pdfBytes);
          const binding=annotationSourceState(local,sourceHash).bindingStatus;
          if (binding==='changed') throw new ApiError('PDF source changed. Reimport before checking.',409);
          if (binding==='original') figures=local.figures||[];
          else text=undefined;
        }
        if (pdfBytes && !text) {
          update('text');
          try {
            parsed=await parsePdf(pdfBytes);text=parsed.text;
            if(!text?.trim())pdfIssue='no-text';
            if(pdfSource==='arxiv')await cache.put(remote.arxivId,pdfBytes);
          }
          catch {pdfIssue='no-text';}
        }
      }
      assertCurrent();
      text=text?.trim();
      const analysis=analyzeText({text:text||'',title:paper.title||'',abstract:paper.abstract||'',configText:body.configText||''});
      const result={analysis,scope:body.text?'excerpt':text?'text':paper.abstract?'abstract':'missing',
        title:paper.title||parsed?.title,pageCount:parsed?.pageCount||paper.pageCount,
        truncated:!!(parsed?.extractionTruncated||paper.extractionTruncated||analysis.truncated||analysis.metricsTruncated||analysis.referencesTruncated),pdfIssue,pdfReason,pdfSource};
      // Make the text portion available before any optional subprocess.
      // Skip lightweight, automatic metadata reads and abstract-only scans.
      if(text&&(body.pdf||body.text||body.checkMetrics===true)&&hasMlscorecheck()){
        update('metrics',0,0,{...result,checkedAt:new Date().toISOString()});
        try {result.binaryEvidence=await checkReportedBinary(text,signal);}
        catch {signal.throwIfAborted();result.binaryEvidence={status:'unavailable'};}
      }
      if (pdfBytes) {
        signal.throwIfAborted();
        assertCurrent();
        try {
          update('images',0,0,{...result,checkedAt:new Date().toISOString()});
          result.figures=await checkFigures({pdfBytes,figures,ai:!!body.ai,elies:!!body.elies,signal,fetchImpl,
            onStage:stage=>update(stage),onImages:images=>{previews=images;}});
        } catch {result.figures={status:'unavailable'};}
        if(body.paperdiff && !signal.aborted){
          assertCurrent();
          update('config');
          try {result.paperdiff=await checkPaperdiff({pdfBytes,configText:body.configText,signal});}
          catch {result.paperdiff={status:'unavailable'};}
        }
        if(body.metacheck && !signal.aborted){
          assertCurrent();
          update('metacheck');
          try {result.metacheck=await runMetacheck({pdfBytes,signal,fetchImpl});}
          catch {result.metacheck={status:'unavailable',checks:[]};}
        }
      }
      signal.throwIfAborted();
      assertCurrent();
      // A file replacement does not necessarily update the library row.
      if(sourceHash){
        if(await pdfRevision(local,store.directory)!==sourceHash)throw changed();
        assertCurrent();
      }
      if(previews?.length)result.figures.previews=keepImages(previews);
      return result;
    } finally {if (body.pdf) analyses--;}
  }
}
