import {useEffect,useRef,useState} from 'react';
import {ShieldCheck,Search,Loader2,Download,X,FileSearch} from 'lucide-react';
import {api,type Paper} from './types';
import {ApiRequestError} from './selection-errors';
import {t} from './i18n';
import {CheckSummary,FigureEvidence,MetacheckEvidence,RecordEvidence,TextEvidence,summarize,type Audit,type BinaryTest,type Findings,type Records} from './IntegrityEvidence';
import {IntegrityVerification} from './IntegrityVerification';
import './integrity.css';

type Caps={online:boolean,openai?:boolean,google?:boolean,upload?:boolean,progress?:boolean,liveEvidence?:boolean,ai:boolean,elies:boolean,metacheck:boolean,binary?:boolean,paperdiff?:boolean};
type Item=Findings & {failed?:boolean};
type Source={id?:string,revision?:string,arxivId?:string,doi?:string,text?:string};
const fromSearch=(p:Paper)=>p.searchScoreId?.startsWith('arxiv:')&&!!p.impactRevision;
const keyOf=(p:Paper)=>JSON.stringify([p.searchScoreId||p.id,p.impactRevision,p.pdfRevision,p.recommendationSourceRevision]);
const hasLocalPdf=(p:Paper)=>!!p.hasPdf&&!p.id.startsWith('arxiv:');
const sourceOf=(p:Paper):Source=>fromSearch(p)?{id:p.searchScoreId,revision:p.impactRevision}:{id:p.id};
const send=<T,>(path:string,body:object,signal:AbortSignal)=>api<T>('/integrity/'+path,{method:'POST',body:JSON.stringify(body),signal});
const lookup=(source:Source,signal:AbortSignal,referenceDois:string[]=[])=>send<Records>('records',
  {...source,referenceDois,consent:true,refIntegrity:true},signal);
const failed=(r:Records)=>r.target.status==='unavailable'||r.refIntegrity?.status==='unavailable'||r.references.some(x=>x.status==='unavailable');
// Never replace useful evidence with an entirely unavailable lookup. A new
// notice or any other usable result must still reach the reviewer.
const noRecords=(r:Records)=>failed(r)&&r.refIntegrity?.status!=='ok'&&
  [r.target,...r.references].every(x=>x.status==='unavailable'||x.status==='missing'||x.status==='unmatched');

function pdfMessage(result:Audit){
  if(result.pdfReason==='address-blocked')return t('arXiv 域名解析到了保留或内网地址，已停止下载。可上传本机 PDF，或检查工作台的 DNS 设置。','The arXiv address resolved to a private or reserved IP. Upload a local PDF or check the workbench DNS settings.');
  if(result.pdfReason==='dns')return t('无法解析 arXiv 域名，请检查网络或上传本机 PDF。','Cannot resolve arXiv. Check the network or upload a local PDF.');
  if(result.pdfReason==='timeout')return t('arXiv 下载超时，请重试或选择本机 PDF。','arXiv timed out. Retry or choose a PDF.');
  if(result.pdfReason==='too-large')return t('该 PDF 超过了 25 MiB 的核查上限。','This PDF exceeds the 25 MiB limit.');
  return result.pdfIssue==='missing'?t('未能读取 PDF。可以直接选择本机 PDF 核查。','PDF unavailable. Choose a local PDF to continue.'):t('未能提取 PDF 文字，仅保留可用证据。','No readable text layer. Only available evidence is shown.');
}

type Progress={stage:string,bytes?:number,total?:number,preview?:Audit};
function progressMessage(p:Progress){
  const labels:Record<string,string>={loading:t('正在读取 PDF…','Reading PDF…'),text:t('正在提取正文…','Extracting text…'),
    metrics:t('正在核算实验指标…','Checking metrics…'),images:t('正在提取图片并比对…','Extracting and comparing figures…'),
    ai:t('Community Forensics 正在检测生成特征…','Community Forensics is running…'),
    elies:t('ELIES 正在比对局部区域…','ELIES is comparing regions…'),
    config:t('正在比对配置…','Comparing settings…'),metacheck:t('正在运行 Metacheck…','Running Metacheck…')};
  if(p.stage==='elies'&&p.total)return t('ELIES 已尝试比对 ','ELIES comparisons attempted ')+(p.bytes??0)+'/'+p.total;
  if(p.stage==='download'){
    const size=(n:number)=>(n/1048576).toFixed(2)+' MiB';
    if(!p.bytes)return t('正在等待 arXiv 返回 PDF…','Waiting for arXiv…');
    return t('正在从 arXiv 下载 ','Downloading from arXiv ')+size(p.bytes||0)+(p.total?' / '+size(p.total):'');
  }
  return labels[p.stage]||t('正在读取 PDF…','Reading PDF…');
}
function PdfProgress({progress:p,cancel}:{progress:Progress,cancel:()=>void}){
  const [seconds,setSeconds]=useState(0);
  useEffect(()=>{
    const start=Date.now();
    const timer=window.setInterval(()=>setSeconds(Math.floor((Date.now()-start)/1000)),1000);
    return ()=>window.clearInterval(timer);
  },[]);
  const ratio=(p.stage==='download'||p.stage==='elies')&&p.total?Math.min(100,Math.floor(100*(p.bytes||0)/p.total)):null;
  return <div className="ic-progress">
    <div className="ic-running"><Loader2 size={14} className="spin"/>
      <span role="status">{progressMessage(p)}{ratio!==null?' · '+ratio+'%':''}</span>
      <span>{seconds} s</span><button type="button" onClick={cancel}>{t('取消','Cancel')}</button>
    </div>
    {ratio!==null&&<progress aria-label={p.stage==='elies'?t('ELIES 比对进度','ELIES progress'):t('PDF 下载','PDF download')} max={100} value={ratio}/>}
    {p.preview?.scope==='text'?<small>{t('正文已读完，可先查看下方复现信息和实验指标。','Full text ready. Review the evidence below while the rest runs.')}</small>:
      p.stage==='download'&&seconds>=10&&<small>{t('下载较慢。可继续等待，或直接选择本机 PDF 核查。','Slow transfer. You can wait or switch to a local PDF.')}</small>}
  </div>;
}

function useIntegrityConnection(){
  const [caps,setCaps]=useState<Caps>();
  const [lost,setLost]=useState(false);
  const refresh=useRef<()=>void>(()=>{});
  useEffect(()=>{
    let closed=false,delay=1000,timer:number|undefined,active:AbortController|undefined;
    async function check(){
      if(closed||active)return;
      window.clearTimeout(timer);
      const request=new AbortController();
      active=request;
      const deadline=window.setTimeout(()=>request.abort(),5000);
      let next=30000;
      try{
        const answer=await api<Caps>('/integrity',{signal:request.signal,cache:'no-store'});
        if(typeof answer?.online!=='boolean')throw Error('Invalid capabilities');
        if(!closed){setCaps(answer);setLost(false);}
        delay=1000;
      }catch{
        if(!closed)setLost(true);
        next=delay;
        delay=Math.min(delay*2,15000);
      }finally{
        window.clearTimeout(deadline);
        active=undefined;
        if(!closed)timer=window.setTimeout(()=>{if(!document.hidden)void check();},next);
      }
    }
    const wake=()=>{if(!document.hidden)void check();};
    refresh.current=check;
    window.addEventListener('online',wake);
    document.addEventListener('visibilitychange',wake);
    void check();
    return ()=>{
      closed=true;
      window.clearTimeout(timer);
      active?.abort();
      window.removeEventListener('online',wake);
      document.removeEventListener('visibilitychange',wake);
    };
  },[]);
  return {caps,lost,retry:()=>refresh.current()};
}
function parseIdentifier(value:string):Source|null{
  const arxivId=value.trim().replace(/^(?:https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)/i,'').replace(/\.pdf$/i,'');
  if(/^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i.test(arxivId)) return {arxivId};
  const doi=value.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i,'');
  return /^10\.\d{4,9}\/[^\s]+$/i.test(doi)?{doi}:null;
}
const name=()=>t('可信度核查','Integrity check');
const review=()=>t('需复核','Review');
function flag(item?:Item){
  if(!item)return '';
  if(summarize(item).review)return review();
  if(item.failed)return t('查询未完成','Incomplete');
  if(item.records?.target.status==='clear')return t('未见更新通告','No notices found');
  if(item.records)return t('发表记录未匹配','Publication unmatched');
  if(item.audit?.scope==='text')return t('已查正文','Text checked');
  if(item.audit?.pdfIssue)return t('全文未读到','Full text unavailable');
  return item.audit?.scope==='abstract'?t('仅摘要','Abstract only'):'';
}

export function useIntegrity(enabled:boolean){
  const [opened,setOpened]=useState<{paper?:Paper,initial?:string}>();
  const [items,setItems]=useState(new Map<string,Item>());
  const [filter,setFilter]=useState('');
  const [auto,setAuto]=useState(false);
  const [batch,setBatch]=useState<{rows:Paper[],offline:boolean}>();
  const [current,setCurrent]=useState('');
  const controller=useRef<AbortController|null>(null);
  const autoRef=useRef(false);
  const publicRows=batch?.rows.filter(fromSearch)||[];
  function store(key:string,item:Item,batchOnly=false){
    setItems(old=>{
      // A background target-only query cannot replace a manually checked bibliography.
      const previous=old.get(key);
      if(batchOnly&&previous?.records?.references.length)return old;
      const next=new Map(old);
      next.delete(key);
      const patch=previous?.records&&item.records&&noRecords(item.records)?{failed:true}:item;
      next.set(key,{...previous,...patch});
      if(next.size>80)next.delete(next.keys().next().value!);
      return next;
    });
  }
  function stop(){
    controller.current?.abort();
    controller.current=null;
    setCurrent('');
  }
  function reset(){
    stop();setBatch(undefined);setFilter('');
  }
  useEffect(()=>()=>controller.current?.abort(),[]);
  useEffect(()=>{
    if(!enabled){reset();setOpened(undefined);}
  },[enabled]);
  useEffect(()=>{
    const code=new URLSearchParams(location.search).get('integrity');
    if(enabled&&code&&code.length<=256&&parseIdentifier(code))setOpened({initial:code});
  },[]);
  async function run(rows:Paper[]){
    stop();
    const job=new AbortController();
    controller.current=job;
    for(const p of rows){
      if(job.signal.aborted)return;
      const key=keyOf(p);setCurrent(key);
      try{
        const records=await lookup(sourceOf(p),job.signal);
        if(!job.signal.aborted)store(key,{records,failed:failed(records)},true);
      }catch(error){
        if(!job.signal.aborted)store(key,{failed:true},true);
        if(!(error instanceof ApiRequestError)||error.status===503)break;
      }
    }
    if(controller.current===job)stop();
  }
  const todo=(rows:Paper[])=>rows.filter(p=>fromSearch(p)&&(!items.get(keyOf(p))?.records||items.get(keyOf(p))?.failed));
  function accept(rows:Paper[],offline:boolean){
    setBatch({rows,offline});
    if(autoRef.current&&!offline)void run(todo(rows));
  }
  const pending=todo(publicRows);
  const checked=publicRows.filter(p=>items.get(keyOf(p))?.records);
  const incomplete=publicRows.filter(p=>items.get(keyOf(p))?.failed).length;
  const reviewCount=(batch?.rows||[]).filter(p=>summarize(items.get(keyOf(p))||{}).review).length;
  function list(rows:Paper[]){
    if(!filter)return rows;
    return rows.filter(p=>{
      const item=items.get(keyOf(p));
      return filter==='review'?item&&summarize(item).review:
        filter==='notice'?item?.records?.target.status==='notice':
        filter==='checked'?!!item?.records:!item?.records||item.failed||item.records.target.status!=='clear'&&item.records.target.status!=='notice';
    });
  }
  function open(paper?:Paper){setOpened({paper});}
  function close(){
    if(opened?.initial||new URLSearchParams(location.search).has('inspect')){
      const url=new URL(location.href);
      url.searchParams.delete('integrity');
      url.searchParams.delete('inspect');
      history.replaceState(history.state,'',url);
    }
    setOpened(undefined);
  }
  const options=<div className="ic-options">
    <button type="button" className="ic-link" onClick={()=>open()}><ShieldCheck size={15}/>{name()}</button>
    {!batch?.offline&&<><label className="score-toggle"><input type="checkbox" checked={auto} onChange={e=>{
      autoRef.current=e.target.checked;setAuto(e.target.checked);
      if(e.target.checked)void run(pending);else stop();
    }}/>{t('自动核查公开记录','Auto-check public records')}</label>
    <span className="score-privacy">{t('仅向 Crossref 和 RefIntegrity 查询公开题名与标识符。','Queries Crossref and RefIntegrity with public titles and IDs only.')}</span></>}
  </div>;
  const controls=publicRows.length>0?<div className="ic-batch">
    <ShieldCheck size={15}/>
    <span role="status">{t('公开记录','Public records')} {checked.length}/{publicRows.length}
      {!!incomplete&&<span> · {t('部分查询未完成','Incomplete')} {incomplete}</span>}
      {!!reviewCount&&<strong className="ic-alert"> · {review()} {reviewCount}</strong>}</span>
    {!batch?.offline&&(current?<button type="button" onClick={stop}><Loader2 size={13} className="spin"/>{t('暂停核查','Pause checks')}</button>:
      !!pending.length&&<button type="button" onClick={()=>void run(pending)}>{t('批量核查','Check records')} ({pending.length})</button>)}
    <select value={filter} aria-label={t('核查筛选','Integrity filter')} onChange={e=>setFilter(e.target.value)}>
      <option value="">{t('全部记录','All records')}</option><option value="review">{review()}</option>
      <option value="notice">{t('论文有通告','Paper notices')}</option>
      <option value="checked">{t('已查询','Queried')}</option><option value="missing">{t('缺少记录或未完成','Unmatched or incomplete')}</option>
    </select>
  </div>:null;
  function action(p:Paper,compact=false){
    const key=keyOf(p),item=items.get(key);
    const status=current===key?t('核查中…','Checking…'):flag(item);
    return <button type="button" className={compact?'icon-button':'ic-link'} onClick={()=>open(p)} title={name()} aria-label={name()} aria-description={p.title}>
      <ShieldCheck size={compact?16:14}/>{!compact&&<>{name()}{status&&<span className={item&&summarize(item).review?'ic-alert':''}> · {status}</span>}</>}
    </button>;
  }
  const selected=opened?.paper;
  const dialog=opened?<IntegrityPanel paper={selected} initial={opened.initial}
    item={selected?items.get(keyOf(selected)):undefined} onClose={close}
    update={item=>{if(selected)store(keyOf(selected),item);}}/>:null;
  return {open,action,options,controls,dialog,accept,reset,list,filtered:!!filter,clear:()=>setFilter('')};
}

function IntegrityPanel({paper,initial,item,onClose,update}:{paper?:Paper,initial?:string,item?:Item,onClose:()=>void,update:(item:Item)=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const {caps,lost,retry}=useIntegrityConnection();
  const [identifier,setIdentifier]=useState(initial||'');
  const [mode,setMode]=useState<'id'|'text'>('id');
  const [text,setText]=useState('');
  const [config,setConfig]=useState('');
  const [diff,setDiff]=useState(true);
  const [file,setFile]=useState<File>();
  const [progress,setProgress]=useState<Progress>({stage:'loading'});
  const choose=useRef<HTMLInputElement>(null);
  const runOnSelect=useRef(false);
  const selectedForCheck=useRef<File|null>(null);
  const [ai,setAi]=useState(true),[elies,setElies]=useState(true),[metacheck,setMetacheck]=useState(false);
  const [edition,setEdition]=useState(0);
  const [local,setLocal]=useState<Item>({});
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const job=useRef<AbortController|null>(null);
  const {records,audit,binary}=paper&&!file?(item||{}):local;
  const preview=busy==='pdf'?progress.preview:undefined;
  const visibleAudit=preview||audit;
  const stats=summarize({records,audit:visibleAudit,binary});
  const publicPaper=!file&&paper&&fromSearch(paper);
  const source:Source|null=file?{}:paper?sourceOf(paper):mode==='id'?parseIdentifier(identifier):text.trim()?{text}:null;
  const libraryPdf=!!(!file&&paper&&hasLocalPdf(paper));
  const analysisSource=libraryPdf?{id:paper!.id}:source;
  const canPdf=!!(file||publicPaper||paper?.hasPdf||source?.arxivId);
  const arxivId=publicPaper?parseIdentifier(paper.searchScoreId!)?.arxivId:source?.arxivId;
  const refs=audit?.analysis.referenceDois||[];
  const target=(publicPaper&&!libraryPdf)||source?.arxivId||source?.doi?source:audit?.analysis.doi?{doi:audit.analysis.doi}:null;
  const isLocal=!!file||libraryPdf||!!(paper&&!publicPaper)||mode==='text';
  const hasResult=!!(records||audit||binary);
  const awaitingText=!!(canPdf&&!records&&!binary&&!visibleAudit?.figures&&
    (visibleAudit?.scope==='abstract'||visibleAudit?.scope==='missing'));
  function reset(){
    setEdition(v=>v+1);setLocal({});setError('');
    setConfig('');setDiff(true);setAi(true);setElies(true);setMetacheck(false);
  }
  function save(part:Item){
    if(paper&&!file)update(part);
    else setLocal(last=>({...last,...part}));
  }
  function selectFile(next?:File,run=false){
    if(next&&(!next.size||next.size>25*1024*1024)){
      setError(t('请选择 25 MiB 以内的 PDF。','Choose a PDF no larger than 25 MiB.'));return;
    }
    cancel();
    selectedForCheck.current=run&&next?next:null;
    reset();setFile(next);
  }
  function cancel(){job.current?.abort();job.current=null;setBusy('');}
  async function request(type:'records'|'text'|'pdf'){
    if(!source){setError(t('请输入有效的 DOI、arXiv 编号或待核查文本。','Enter a DOI, arXiv ID or text.'));return;}
    cancel();
    const task=new AbortController();job.current=task;
    setBusy(type);setError('');
    let timer:number|undefined;
    try{
      if(type==='records'){
        const result=await lookup(target||{},task.signal,refs.slice(0,12));
        if(!task.signal.aborted){
          if(records&&noRecords(result)){
            save({failed:true});
            setError(t('暂时连不上文献数据库，已保留上次的记录和查询时间。','The registries are unavailable. Previous results and their timestamp are retained.'));
          }else save({records:result,failed:failed(result)});
        }
      }else{
        const full=type==='pdf';
        const options={configText:config.trim()||undefined,paperdiff:!!(full&&diff&&caps?.paperdiff&&config.trim()),
          metacheck:!!(full&&metacheck&&caps?.metacheck),ai:!!(full&&ai&&caps?.ai),elies:!!(full&&elies&&caps?.elies)};
        const token=full&&caps?.progress?crypto.randomUUID():null;
        setProgress({stage:'loading'});
        if(token){
          let wantPreview=!!caps?.liveEvidence;
          const poll=async()=>{
            if(job.current!==task)return;
            try{
              const p=await api<Progress>('/integrity/progress/'+token+(wantPreview?'?preview=1':''),{signal:task.signal,cache:'no-store'});
              if(job.current===task&&p.stage!=='pending'){
                if(p.preview&&p.stage!=='metrics')wantPreview=false;
                setProgress(last=>({...p,preview:p.preview||last.preview}));
              }
            }catch{/* The main request owns the error and cancellation state. */}
            if(job.current===task)timer=window.setTimeout(poll,1000);
          };
          timer=window.setTimeout(poll,500);
        }
        const form=file&&full?new FormData():null;
        if(form&&file){form.append('file',file,'article.pdf');form.append('options',JSON.stringify(options));}
        const result=await api<Audit>(form?'/integrity/file':'/integrity/analyze',{method:'POST',
          body:form||JSON.stringify({...analysisSource,pdf:full,...options,
            ...(!full&&type==='text'&&caps?.liveEvidence&&!paper?.hasPdf&&!publicPaper?{checkMetrics:true}:{})}),signal:task.signal,
          headers:token?{'x-integrity-progress':token}:undefined});
        if(!task.signal.aborted){
          if(full&&result.pdfIssue&&audit?.scope==='text'&&result.scope!=='text'){
            setError(pdfMessage(result)+' '+t('仍显示上次的全文报告。','The previous full report is still displayed.'));
            return;
          }
          const staleReferences=!!records && (audit?.analysis.doi!==result.analysis.doi&&isLocal ||
            !!records.references.length && JSON.stringify(refs.slice(0,12))!==JSON.stringify(result.analysis.referenceDois.slice(0,12)));
          save({audit:result,...(staleReferences?{records:undefined,failed:false}:{})});
        }
      }
    }catch(reason){
      if(!task.signal.aborted){
        if(!(reason instanceof ApiRequestError))retry();
        setError(file&&reason instanceof ApiRequestError&&[400,413].includes(reason.status)?
          t('请确认所选文件为完整的 PDF，大小不超过 25 MiB。','Choose a complete PDF up to 25 MiB.'):
          reason instanceof ApiRequestError&&reason.status===429?t('另有核查正在运行，请等当前核查完成后重试。','Other checks are running. Try again when they finish.'):
          reason instanceof ApiRequestError&&reason.status===503?t('离线模式下没有该版本的缓存，请选择本机 PDF。','Offline, no cached copy. Choose a local PDF.'):
          reason instanceof ApiRequestError&&reason.status===409?
          (publicPaper&&!libraryPdf?t('这条检索记录已过期，请重新搜索后再核查。','Search result expired. Search again to refresh this entry.'):
            t('论文版本已变更，请重新打开论文并核对 PDF。','The paper changed. Reopen it and verify its PDF.')):
          t('本次核查未完成，请检查连接后重试。','The check did not finish. Check the connection and retry.'));
      }
    }finally{window.clearTimeout(timer);if(job.current===task){job.current=null;setBusy('');}}
  }
  useEffect(()=>{
    const node=dialog.current!;
    node.showModal?.();
    return ()=>{job.current?.abort();node.close?.();};
  },[]);
  // Only load the on-device metadata once. Reconnecting must never repeat
  // external queries, PDF downloads, or user-initiated detector jobs.
  const ready=!!caps;
  useEffect(()=>{
    if(!ready)return;
    if(file&&selectedForCheck.current===file){selectedForCheck.current=null;void request('pdf');}
    else if(paper&&!file&&!audit)void request('text');
  },[ready,file]);
  function download(){
    const reportFile=new Blob([JSON.stringify({title:file?file.name:paper?.title||audit?.title,identifier:!file&&mode==='id'?identifier||undefined:undefined,records,audit,binary,
      note:'Evidence for review only. Coverage is partial and cannot establish misconduct.'},(key,value)=>key==='id'?undefined:value,2)],{type:'application/json'});
    const link=document.createElement('a');
    link.href=URL.createObjectURL(reportFile);link.download='paper-integrity.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  return <dialog ref={dialog} className="ic-dialog" aria-label={name()} onCancel={e=>{e.preventDefault();onClose();}}>
    <header><ShieldCheck size={20}/><h2>{name()}</h2>
      {hasResult&&<button type="button" className="ic-link" onClick={download}><Download size={14}/>JSON</button>}
      <button type="button" className="icon-button" aria-label={t('关闭核查','Close check')} onClick={onClose}><X size={18}/></button>
    </header>
    <div className="ic-content">
      {caps?.upload&&<div className="ic-actions ic-upload">
        <input hidden type="file" ref={choose} accept=".pdf,application/pdf" onChange={e=>{
          const selected=e.target.files?.[0];e.target.value='';if(selected)selectFile(selected,runOnSelect.current);
        }}/>
        <button type="button" disabled={!!busy} className="ic-link" onClick={()=>{runOnSelect.current=false;choose.current?.click();}}>
          <FileSearch size={15}/>{file?t('更换 PDF','Change PDF'):t('选择本机 PDF','Choose local PDF')}</button>
        {file?<button type="button" className="ic-link" disabled={!!busy} onClick={()=>selectFile()}>{t('返回原记录','Return to source')}</button>:
          <small>{t('仅本次核查，不加入文库','One-time check · no import')}</small>}
      </div>}
      {file?<><h3 className="ic-title">{file.name}</h3><small>{t('单独分析所选文件，不与搜索记录合并。','Checking the file separately from search results.')}</small></>:paper?<h3 className="ic-title">{paper.title}</h3>:<>
        <div className="ic-switch">{(['id','text'] as const).map(id=><button type="button" disabled={!!busy} key={id}
          aria-pressed={mode===id} onClick={()=>{setMode(id);reset();}}>
          {id==='id'?'DOI / arXiv':t('粘贴原文','Paste text')}</button>)}</div>
        {mode==='id'?<form onSubmit={e=>{e.preventDefault();if(!busy&&!lost&&caps?.online)void request('records');}}>
          <input disabled={!!busy} type="text" aria-label="DOI / arXiv" maxLength={256} placeholder="10.1021/am300292v  /  2006.16236"
            value={identifier} onChange={e=>{setIdentifier(e.target.value);reset();}}/>
        </form>:<textarea disabled={!!busy} maxLength={60000} aria-label={t('粘贴原文','Paste text')} rows={5}
          placeholder={t('粘贴论文正文、报告指标或参考文献…','Paste paper text, metrics or references…')}
          value={text} onChange={e=>{setText(e.target.value);reset();}}/>}
        <small>{t('可直接选择本机 PDF，或通过文库核查已导入的论文。','Select a PDF above or check an imported paper in the library.')}</small>
      </>}
      {(hasResult||preview)&&<div className="ic-overview" role="status">
        {awaitingText?<strong>{visibleAudit?.pdfIssue?t('正文未读到','Full text unavailable'):t('尚未核查全文','Full text not checked')}</strong>:<>
        <strong className={stats.review?'ic-alert':''}>{stats.review?review():stats.covered?t('已核查部分证据','Partial evidence checked'):t('现有证据不足','Insufficient evidence')}</strong>
        <span>{t('证据覆盖','Coverage')} {stats.covered}/{stats.total}</span></>}
        {visibleAudit&&<span>{({text:t('正文','Full text'),abstract:t('仅摘要','Abstract only'),excerpt:t('粘贴文本','Pasted text'),missing:t('无正文','No text')} as Record<string,string>)[visibleAudit.scope]}
          {visibleAudit.pageCount?' · '+visibleAudit.pageCount+t(' 页',' pp.'):''}{visibleAudit.truncated?t(' · 已截断',' · Truncated'):''}</span>}
      </div>}
      <details className="ic-help"><summary>{t('如何解读核查结果','Interpretation and coverage')}</summary>
        <p>{t('覆盖项为发表记录、参考文献、正文复现信息、实验指标、训练配置、图片比对和图片 AI 检测。每类有可用结果计一项，未覆盖的项目不扣分。通告、数据差异和相似图片均需核对上下文。核查不改变 NAIP 分数，也无法据此推断造假概率。','One point of coverage each for publication, references, full-text indicators, metrics, config, figure comparison and AI analysis. Review notices, discrepancies and similar images in context. These checks leave NAIP unchanged and cannot establish fraud.')}</p>
      </details>
      {lost?<div role="alert" className="ic-reconnect">
        <span>{t('暂时连不上本机工作台，正在自动重连。','Reconnecting to the local workbench.')}
          {hasResult&&t(' 已保留上次报告，可导出 JSON。',' The last report is available for JSON export.')}
          <small>{t('如果服务已停止，请启动工作台，保留此窗口即可。','If the service stopped, start it again and leave this dialog open.')}</small>
        </span>
        <button type="button" onClick={retry}>{t('立即重连','Reconnect now')}</button>
      </div>:!caps?<div role="status" className="ic-running">{t('正在连接本机工作台…','Connecting to the local workbench…')}</div>:
        error&&<p role="alert" className="ic-alert">{error}</p>}
      {busy&&busy!=='pdf'&&<div role="status" className="ic-running"><Loader2 size={14} className="spin"/>{busy==='records'?t('正在查询公开记录…','Looking up records…'):t('正在核对文本…','Checking text…')}
        <button onClick={cancel}>{t('取消','Cancel')}</button></div>}
      {(paper||mode==='text'||canPdf)&&<section><h3>{canPdf?t('全文与图片','Full text and figures'):t('文本核查','Text checks')}</h3>
        {audit?.title&&!paper&&<p>{audit.title}</p>}
        <small>{libraryPdf?t('使用文库中的 PDF，在本机分析。','Use the PDF in your library locally.'):publicPaper||source?.arxivId?t('按版本读取 arXiv 原文，公开 PDF 在本机缓存 24 小时，不加入文库。','Cache the versioned public PDF locally for 24 hours without importing it.'):
          t('在本机分析可用原文。默认不上传 PDF、图片或配置。','Analyze available content locally. PDFs, images and configs stay local by default.')}
          {arxivId&&<> <a target="_blank" rel="noreferrer" href={'https://arxiv.org/pdf/'+arxivId}>{t('打开原版 PDF','Open original PDF')} ↗</a></>}</small>
        <details><summary>{t('对照训练配置','Compare training configuration')}</summary>
          <textarea rows={3} disabled={!!busy} maxLength={24000} value={config} aria-label={t('训练配置','Training config')}
            placeholder={'learning_rate: 0.0005\nbatch_size: 32'} onChange={e=>setConfig(e.target.value)}/>
          <small>{t('粘贴参数片段后重新核查。仅比较静态值，不执行代码。','Paste a snippet and rerun. Only static parameters are compared. No code is executed.')}</small>
          {canPdf&&<label><input type="checkbox" checked={!!(diff&&caps?.paperdiff&&config.trim())} disabled={!config.trim()||!caps?.paperdiff||!!busy} onChange={e=>setDiff(e.target.checked)}/>
            paperdiff · {caps?.paperdiff?t('对比 PDF 与粘贴的 YAML / JSON','Compare PDF with pasted YAML / JSON'):t('未配置','Not configured')}</label>}
        </details>
        {canPdf&&<details><summary>{t('可选本机工具','Optional local tools')}</summary>
          {([['Metacheck',caps?.metacheck,metacheck,setMetacheck],['Community Forensics',caps?.ai,ai,setAi],['ELIES',caps?.elies,elies,setElies]] as const).map(([label,enabled,value,set])=>
            <label key={label}><input type="checkbox" disabled={!enabled||!!busy} checked={!!enabled&&value} onChange={e=>set(e.target.checked)}/>{label} {label==='Metacheck'?(enabled?t('· 本机已连接','· Connected locally'):t('· 本机未连接','· Disconnected')):!enabled&&t('· 未配置','· Not configured')}</label>)}
          <small>{t('勾选 Metacheck 后，整份 PDF 将交给本机服务检查统计报告和伦理声明。Community Forensics 与 ELIES 仅在本机检查图片。','When selected, local Metacheck receives the full PDF to check statistics and ethics statements. Community Forensics and ELIES check images locally.')}</small>
        </details>}
        {canPdf&&<small className="ic-tool-note">{[t('复现信息','Reproducibility'),t('实验一致性','Consistency'),t('整图与子图比对','Figure and panel comparison'),ai&&caps?.ai&&'Community Forensics',elies&&caps?.elies&&'ELIES',diff&&caps?.paperdiff&&config.trim()&&'paperdiff',metacheck&&caps?.metacheck&&'Metacheck'].filter(Boolean).join(' · ')}</small>}
        <div className="ic-actions ic-run">
          <button type="button" className="ic-primary" disabled={!!busy||lost||!caps||!!(canPdf&&!isLocal&&!caps.online&&!caps.upload)}
            onClick={()=>void request(canPdf?'pdf':'text')}>
            <FileSearch size={15}/>{canPdf?t('一键核查全文与图片','Check full text and figures'):t('核查文本','Check text')}</button>
          {caps?.upload&&!file&&canPdf&&(!busy||busy==='pdf'&&['loading','download'].includes(progress.stage))&&
            <button type="button" className="ic-link" disabled={lost} onClick={()=>{runOnSelect.current=true;choose.current?.click();}}>
              {t('选本机 PDF 并核查','Choose PDF and check')}</button>}
        </div>
        {busy==='pdf'?<PdfProgress progress={progress} cancel={cancel}/>:<>
          {audit?.pdfSource&&<div role="status" className="ic-complete">
            {audit.scope==='text'?t('已读取正文','Full text ready'):t('已读取文件','File loaded')}
            {audit.pageCount&&' · '+audit.pageCount+t(' 页',' pp.')} · {audit.pdfSource==='cache'?t('本机缓存','Local cache'):audit.pdfSource==='arxiv'?'arXiv':t('本机 PDF','Local PDF')}
            {audit.figures?.scanned?' · '+audit.figures.scanned+t(' 个图片区',' regions'):''}</div>}
          {audit?.pdfIssue&&<p className="ic-alert" role="alert">{pdfMessage(audit)}</p>}
          {audit?.pdfIssue==='missing'&&audit.scope!=='text'&&<small>{t('本次没有拿到原文，复现信息、实验一致性和图片检测均未运行。','No PDF was retrieved. Reproducibility, consistency and image checks did not run.')}</small>}
        </>}
        {canPdf&&<CheckSummary audit={busy==='pdf'?preview:audit} pending={busy==='pdf'?progress.stage:undefined}/>}
        {busy==='pdf'&&!preview&&audit?.scope==='text'&&<small>{t('重新核查期间，下方保留上次的报告。','The previous report remains below during the new check.')}</small>}
      </section>}
      {visibleAudit&&<>
        <TextEvidence audit={visibleAudit}/>
        <MetacheckEvidence audit={visibleAudit}/>
        <FigureEvidence audit={visibleAudit}/>
        <IntegrityVerification key={visibleAudit.checkedAt} audit={visibleAudit} caps={caps} disabled={lost||!!busy} save={a=>save({audit:a})}/>
      </>}
      <section><h3>{t('发表与引用记录','Publication and references')}</h3>
        {records&&<RecordEvidence records={records}/>}
        {records&&failed(records)&&<small className="ic-alert" role="status">{t('部分文献记录暂时无法获取，可稍后重新查询。','Some registry data is unavailable. Try the lookup again later.')}</small>}
        {audit&&(isLocal||refs.length>0)&&<div className="ic-record">
          {isLocal&&<div>{t('识别的论文 DOI','Detected DOI')} · {audit.analysis.doi||t('未找到','None')}</div>}
          <details><summary>{t('提取的参考文献 DOI','Extracted reference DOIs')} · {refs.length}{refs.length>12&&t('（仅核对前 12 个）',' (first 12 checked)')}</summary>
            {refs.slice(0,12).map(d=><div key={d}>{d}</div>)}</details>
        </div>}
        <small>{isLocal?t('点击查询只向 Crossref 发送识别的 DOI（含前 12 个引用 DOI），向 RefIntegrity 发送论文 DOI。','Send only detected DOIs (including up to 12 references) to Crossref and the paper DOI to RefIntegrity on click.'):
          t('向 Crossref 查询 DOI 或公开题名及前 12 个引用 DOI，向 RefIntegrity 查询论文 DOI。arXiv 编号可用于匹配公开记录。','Query Crossref by DOI or public title and up to 12 cited DOIs, and RefIntegrity by DOI. arXiv IDs can match public records.')}</small>
        <button type="button" className="ic-primary" disabled={!!busy||lost||!caps?.online||(isLocal&&!target&&!refs.length)} onClick={()=>void request('records')}>
          <Search size={14}/>{caps&&!caps.online?t('离线模式','Offline'):records?t('重新查询记录','Check again'):t('联网查通告与引用','Check notices and references')}</button>
      </section>
      <BinaryPanel key={edition} enabled={!!caps?.binary} lost={lost} result={binary} save={r=>save({binary:r})}/>
      <footer>{t('仅供筛查，需核对版本、原始数据及作者说明。','For screening only. Verify the version, original data and author explanations.')}</footer>
    </div>
  </dialog>;
}

function BinaryPanel({enabled,lost,result,save}:{enabled:boolean,lost:boolean,result?:BinaryTest,save:(value?:BinaryTest)=>void}){
  const names={p:t('正例数','Positives'),n:t('负例数','Negatives'),acc:t('准确率','Accuracy'),sens:t('敏感度','Sensitivity'),spec:t('特异度','Specificity'),eps:t('舍入容差','Tolerance')};
  const example={p:100,n:100,acc:0.90,sens:0.80,spec:0.90,eps:0.005};
  const pending=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  const form=useRef<HTMLFormElement>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function check(){
    const values=Object.fromEntries([...new FormData(form.current!)].map(([k,v])=>[k,Number(v)]));
    const req=new AbortController();
    pending.current=req;setBusy(true);setError(false);
    try{
      const answer=await send<BinaryTest>('binary',values,req.signal);
      if(!req.signal.aborted)save({...answer,values});
    }catch{if(!req.signal.aborted)setError(true);}
    finally{if(!req.signal.aborted)setBusy(false);}
  }
  return <section><details>
    <summary>mlscorecheck · {t('二分类指标联合核验','Binary classification check')}{!enabled&&t(' · 未配置',' · Not configured')}</summary>
    <small>{t('适用于同一测试集的一次二分类评估。三项指标填写 0 至 1 的小数，不适用于交叉验证均值。','Use a single binary test set. Enter scores between 0 and 1. Exclude cross-validation means.')}</small>
    {enabled&&<form ref={form} onSubmit={e=>{e.preventDefault();if(!busy&&!lost)void check();}} onChange={()=>{save(undefined);setError(false);}}>
      <div className="ic-inputs">{(Object.keys(names) as (keyof typeof names)[]).map(k=>{
        const count=k==='p'||k==='n';
        return <label key={k}>{names[k]}<input type="number" disabled={busy} required name={k} step={count?1:'any'} min={count?1:0} max={count?999999:k==='eps'?0.05:1}
          defaultValue={result?.values[k]??(k==='eps'?0.005:'')} placeholder={String(example[k])}/></label>;
      })}</div>
      <button className="ic-primary" type="submit" disabled={busy||lost}>{busy?t('核验中…','Checking…'):t('核验指标','Check metrics')}</button>
      {(result||error)&&<p role="status">{error||result?.status!=='ok'?t('未完成，请检查输入、样本量及环境。','Incomplete. Check values, sample size and setup.'):
        result.inconsistent?t('在指定容差下无法同时成立，请复核。','Inconsistent at the given tolerance. Please review.'):t('在指定容差下存在可行的混淆矩阵。','A compatible confusion matrix exists within tolerance.')}</p>}
    </form>}
  </details></section>;
}
