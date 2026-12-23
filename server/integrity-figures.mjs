import {eliesProgress} from './integrity-elies.mjs';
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
async function runDetector(config,key,images,signal,progress){
  let directory;
  try{
    directory=await mkdtemp(join(tmpdir(),'pw-figures-'));
    return await new Promise(resolve=>{
      const child=execFile(config.python,['-IB',adapter,key,config[key],directory],{
        cwd:directory,signal,timeout:progress?90_000:45_000,killSignal:'SIGKILL',maxBuffer:64*1024,windowsHide:true,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,
          HF_HUB_OFFLINE:'1',OMP_NUM_THREADS:'2',OPENBLAS_NUM_THREADS:'2'},
      },(error,stdout)=>{
        if(error)return resolve(null);
        try{resolve(JSON.parse(stdout.trim().split('\n').at(-1)));}catch{resolve(null);}
      });
      if(progress)child.stdout.on('data',chunk=>progress.accept(chunk.toString('utf8')));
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
    const {scanned,truncated,duplicates,duplicatesTruncated,images,panels}=data;
    // Server-only preview handoff. Images stay out of the report and use the
    // same bounded, raster-first selection and labels as the two detectors.
    onImages?.(images);
    Object.assign(report,{status:scanned?'ok':'empty',scanned,truncated,duplicates,duplicatesTruncated,panels});
    if(!images.length){
      if(useAi)report.ai.status='empty';
      if(useElies)report.elies.status='empty';
      return report;
    }
    if(useAi){
      onStage?.('ai');
      const batch=images.slice(0,12);
      const scores=await runDetector(config,'ai',batch,signal);
      signal?.throwIfAborted();
      if(Array.isArray(scores)&&scores.length===batch.length&&scores.every(s=>Number.isFinite(s)&&s>=0&&s<=1)){
        report.ai={status:scores.length<scanned?'partial':'ok',scores:scores.map((score,i)=>({image:batch[i].label,score}))};
      }
    }
    if(useElies){
      const progress=eliesProgress(images,onStage);
      onStage?.('elies',0,progress.total);
      const result=await runDetector(config,'elies',images,signal,progress);
      signal?.throwIfAborted();
      const summary=progress.finish(result);
      if(summary)report.elies=summary;
    }
    return report;
  }finally{active--;}
}
