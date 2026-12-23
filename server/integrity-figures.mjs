import {Worker} from 'node:worker_threads';
import {execFile} from 'node:child_process';
import {statSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validatePdfImageRegion} from './pdf-images.mjs';

const adapter=fileURLToPath(new URL('../tools/integrity-figures/check.py',import.meta.url));
let active=0;

function file(path){
  try{return typeof path==='string'&&isAbsolute(path)&&statSync(path).isFile();}
  catch{return false;}
}
function settings(){
  const python=process.env.PAPER_WORKBENCH_FORENSICS_PYTHON;
  const ai=process.env.PAPER_WORKBENCH_COMMFOR_MODEL;
  const elies=process.env.PAPER_WORKBENCH_ELIES_DIR;
  return {python:file(python)?python:null,ai:file(ai)?ai:null,
    elies:elies&&file(join(elies,'src','detector.py'))?elies:null};
}

export function figureCapabilities(){
  const {python,ai,elies}=settings();
  return {ai:Boolean(python&&ai),elies:Boolean(python&&elies)};
}

function extract(bytes,figures,includeImages,signal){
  const valid=[];
  for(const f of (Array.isArray(figures)?figures:[]).slice(0,128)){
    if(!Number.isInteger(f?.page)||!f.crop||f.page<1)continue;
    try{valid.push({page:f.page,crop:validatePdfImageRegion(f.crop)});}catch{ /* skip invalid stored crop */ }
  }
  return new Promise(resolve=>{
    const data=new Uint8Array(bytes);
    const worker=new Worker(new URL('./integrity-figures-worker.mjs',import.meta.url),{
      workerData:{bytes:data,figures:valid,includeImages},transferList:[data.buffer],
      resourceLimits:{maxOldGenerationSizeMb:256},execArgv:[],
    });
    let settled=false;
    const finish=result=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      void worker.terminate();
      resolve(result);
    };
    const cancel=()=>finish(null);
    const timer=setTimeout(cancel,24000);
    worker.once('error',cancel);
    worker.once('exit',cancel);
    worker.once('message',finish);
    signal?.addEventListener('abort',cancel,{once:true});
    if(signal?.aborted)cancel();
  });
}

// No user paths or shell expressions from the HTTP request. The two optional
// detectors run independently and receive only area pixels via a private pipe.
async function runDetector(config,key,images,signal){
  let directory;
  try{
    directory=await mkdtemp(join(tmpdir(),'pw-figures-'));
    return await new Promise(resolve=>{
      const child=execFile(config.python,['-IB',adapter,key,config[key],directory],{
        cwd:directory,signal,timeout:45_000,killSignal:'SIGKILL',maxBuffer:64*1024,windowsHide:true,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,
          HF_HUB_OFFLINE:'1',OMP_NUM_THREADS:'2',OPENBLAS_NUM_THREADS:'2'},
      },(error,stdout)=>{
        if(error)return resolve(null);
        try{resolve(JSON.parse(stdout));}catch{resolve(null);}
      });
      child.stdin?.on('error',()=>child.kill('SIGKILL'));
      child.stdin?.end(JSON.stringify(images.map(i=>Buffer.from(i.png).toString('base64'))));
    });
  }catch{return null;}
  finally{if(directory)await rm(directory,{recursive:true,force:true,maxRetries:2});}
}

export async function checkFigures({pdfBytes,figures=[],ai=false,elies=false,signal,onImages,onStage}={}){
  signal?.throwIfAborted();
  const config=settings();
  const mode=(key,requested)=>requested!==true?'off':config.python&&config[key]?'unavailable':'unconfigured';
  const report={status:'unavailable',scanned:0,truncated:false,duplicates:[],
    ai:{status:mode('ai',ai),scores:[]},elies:{status:mode('elies',elies),pairs:null,matches:[],checked:0}};
  if(!pdfBytes?.byteLength)return {...report,status:'missing'};
  if(pdfBytes.byteLength>25*1024*1024)return {...report,truncated:true};
  if(active>=2)return {...report,status:'busy'};
  active++;
  try{
    const useAi=report.ai.status==='unavailable',useElies=report.elies.status==='unavailable';
    const data=await extract(pdfBytes,figures,useAi||useElies||typeof onImages==='function',signal);
    signal?.throwIfAborted();
    if(!data||data.error)return report;
    const {scanned,truncated,duplicates,images}=data;
    // Server-only preview handoff. Images stay out of the report and use the
    // same bounded, raster-first selection and labels as the two detectors.
    onImages?.(images);
    Object.assign(report,{status:scanned?'ok':'empty',scanned,truncated,duplicates});
    if(!images.length){
      if(useAi)report.ai.status='empty';
      if(useElies)report.elies.status='empty';
      return report;
    }
    if(useAi){
      onStage?.('ai');
      const scores=await runDetector(config,'ai',images,signal);
      signal?.throwIfAborted();
      if(Array.isArray(scores)&&scores.length===images.length&&scores.every(s=>Number.isFinite(s)&&s>=0&&s<=1)){
        report.ai={status:scores.length<scanned?'partial':'ok',scores:scores.map((score,i)=>({image:images[i].label,score}))};
      }
    }
    if(useElies){
      onStage?.('elies');
      const batch=images.slice(0,4);
      const result=await runDetector(config,'elies',batch,signal);
      signal?.throwIfAborted();
      const matches=Array.isArray(result)?result:result?.matches;
      const skipped=Array.isArray(result)?[]:result?.skipped;
      const attemptedPairs=batch.length*(batch.length+1)/2;
      const valid=p=>Array.isArray(p)&&p.slice(0,2).every(i=>Number.isInteger(i)&&i>=0&&i<batch.length)&&p[0]<=p[1];
      if(Array.isArray(matches)&&Array.isArray(skipped)&&matches.length+skipped.length<=attemptedPairs&&
          matches.every(p=>valid(p)&&p.length===2)&&skipped.every(p=>valid(p)&&p.length===3&&['sparse','failed'].includes(p[2]))){
        const key=([i,j])=>i*batch.length+j;
        if(new Set([...matches,...skipped].map(key)).size!==matches.length+skipped.length)return report;
        const missing=new Set(skipped.map(key));
        const covered=new Set();
        for(let i=0;i<batch.length;i++)for(let j=i;j<batch.length;j++){
          if(!missing.has(key([i,j])))covered.add(i).add(j);
        }
        const checkedPairs=attemptedPairs-skipped.length;
        const status=!skipped.length?'ok':checkedPairs?'partial':
          skipped.every(p=>p[2]==='sparse')?'insufficient':'unavailable';
        report.elies={status,pairs:checkedPairs?matches.length:null,checked:covered.size,checkedPairs,attemptedPairs,
          matches:matches.map(([i,j])=>({a:batch[i].label,b:batch[j].label}))};
      }
    }
    return report;
  }finally{active--;}
}
