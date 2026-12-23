import {useEffect,useRef,useState} from 'react';
import {ChartNoAxesColumn,Loader2} from 'lucide-react';
import {api,type Paper} from './types';
import {t} from './i18n';
import {failure,unavailable} from './PaperImpact';
import {ApiRequestError} from './selection-errors';
import {localReview} from '../shared/abstract-signals.mjs';
import {useSearchCitations, type CitationSearch} from './SearchCitations';
import './search-scoring.css';

type Order = 'score'|'current'|'citations'|'default';
type ModelVersion = 'v1'|'v2.1';
type Version = ModelVersion|'signals';
export type SearchScoring = {origin:string; versions:ModelVersion[]; cacheOnly?:boolean};
type Batch = {papers:Paper[]; target:SearchScoring; version:Version};
type Score = {score:number; rawScore:number; reason?:string};
type Entry = {score?:Score; error?:string};
type Provider = {id:string; origin:string; revision:string; available:boolean};
const autoKey='pw-auto-score-arxiv';
const key=(p:Paper)=>p.id+'/'+p.impactRevision;
const eligible=(p:Paper,v?:Version)=>v==='signals'
  ? !!(p.title?.trim()&&p.abstract?.trim())&&p.impactUnavailable!=='excerpt'
  : !!p.impactRevision&&!p.impactUnavailable;
const isPublic=(p:Paper)=>p.searchScoreId?.startsWith('arxiv:')===true;
const metric=(v:Version)=>v==='signals'?t('摘要要素','Signals'):v==='v2.1'?t('质量','Quality'):t('预测影响力','Predicted impact');

async function scorePublic(p:Paper,version:ModelVersion,signal:AbortSignal) {
  const r=await api<Score & {version:Version}>('/search/score',{
    method:'POST',signal,body:JSON.stringify({id:p.searchScoreId,revision:p.impactRevision,version}),
  });
  if(r.version!==version)throw new Error('Wrong model version');
  return r;
}

export function useSearchScoring(discover:boolean) {
  const citations=useSearchCitations(discover);
  const [target,setTarget]=useState<SearchScoring>();
  const [batch,setBatch]=useState<Batch>();
  const [preferred,setPreferred]=useState<Version>('v2.1');
  const [auto,setAuto]=useState(()=>{
    try{return localStorage.getItem(autoKey)==='on';}catch{return false;}
  });
  const [active,setActive]=useState('');
  const [minimum,setMinimum]=useState('');
  const [limit,setLimit]=useState(0);
  const [order,setOrder]=useState<Order>('score');
  const [entries,setEntries]=useState(new Map<string,Entry>());
  const [blocked,setBlocked]=useState('');
  // An in-flight search may finish after the user changes either control.
  const preferences=useRef({auto,preferred});
  const publicScores=useRef(new Map<string,Score>());
  const localScores=useRef(new Map<string,Score>());
  const job=useRef<AbortController|null>(null);
  const config=batch?.target??target;
  const version=batch?.version??(preferred==='signals'||config?.versions.includes(preferred)?preferred:config?.versions[0]);
  const rows=batch?.papers??[];
  const scoreFor=(p:Paper):Score|undefined=>entries.get(key(p))?.score??(version==='v1'?p.impact:undefined);

  useEffect(()=>{
    if(!discover||target||batch)return;
    const controller=new AbortController();
    api<{scoring?:SearchScoring}>('/search?q=',{signal:controller.signal})
      .then(r=>{if(!controller.signal.aborted&&r.scoring)setTarget(r.scoring);}).catch(()=>{});
    return ()=>controller.abort();
  },[discover,target,batch]);
  useEffect(()=>()=>{job.current?.abort();},[discover]);

  function stop(){
    job.current?.abort();
    job.current=null;
    setActive('');
  }
  function reset(){
    stop();
    localScores.current.clear();
    setBlocked('');
    setBatch(undefined);
    setEntries(new Map());
    setMinimum('');
    setLimit(0);
    setOrder('score');
    citations.reset();
  }
  async function run(group:Batch,queue:Paper[],localConsent=false){
    stop();
    setBlocked('');
    if(!queue.length||(group.target.cacheOnly&&group.version!=='signals'))return;
    if(group.version==='signals'){
      // Score only in the browser, with a separate label and no remote cache.
      setEntries(new Map(queue.map(p=>{
        const result=localReview(p);
        return [key(p),{score:{...result,rawScore:result.score}}];
      })));
      return;
    }
    const modelVersion=group.version;
    const controller=new AbortController();
    job.current=controller;
    const {signal}=controller;
    const save=(p:Paper,entry:Entry)=>setEntries(previous=>new Map(previous).set(key(p),entry));
    let reviewed:Provider|undefined;
    async function predict(p:Paper){
      if(isPublic(p))return scorePublic(p,modelVersion,signal);
      if(!localConsent)throw new Error('Not reviewed');
      if(!reviewed){
        const {providers}=await api<{providers:Provider[]}>('/impact-demo',{signal});
        const id=group.version==='v1'?'naip':'quality';
        reviewed=providers.find(item=>item.id===id&&item.available&&item.origin===group.target.origin);
        if(!reviewed)throw new ApiRequestError('Service changed',409);
      }
      return api<Score>('/impact-demo',{method:'POST',signal,body:JSON.stringify({
        title:p.title,abstract:p.abstract,provider:reviewed.id,consent:true,revision:reviewed.revision,
      })});
    }
    let consecutive=0;
    for(const p of queue){
      if(signal.aborted)return;
      setActive(key(p));
      try{
        const result=await predict(p);
        if(signal.aborted)return;
        if(!Number.isFinite(result.score)||result.score<0||result.score>1||!Number.isFinite(result.rawScore))
          throw new Error('Invalid score');
        if(isPublic(p)){
          const cache=publicScores.current;
          cache.set(group.version+'/'+p.impactRevision,result);
          if(cache.size>300)cache.delete(cache.keys().next().value!);
        }else localScores.current.set(group.version+'/'+key(p),result);
        save(p,{score:result});
        consecutive=0;
      }catch(error){
        if(signal.aborted)return;
        const errorText=failure(error,!group.target.origin.endsWith('.hf.space'));
        save(p,{error:errorText});
        consecutive++;
        if(consecutive>=3||(error instanceof ApiRequestError&&[429,503].includes(error.status))){
          setBlocked(errorText);
          break;
        }
      }
    }
    if(!signal.aborted)stop();
  }
  function accept(papers:Paper[],scoring?:SearchScoring,input?:CitationSearch & {query:string;sort?:string|null},switching=false){
    if(switching){
      stop();
      setBlocked('');
    }else reset();
    if(!scoring)return;
    setTarget(scoring);
    const {preferred:next,auto:enabled}=preferences.current;
    const selected=next==='signals'||scoring.versions.includes(next)?next:(scoring.versions[0]??'signals');
    if(input?.citationSource&&papers.some(isPublic)){
      citations.accept(input,!!scoring.cacheOnly,enabled&&selected!=='signals');
      if(scoring.cacheOnly&&input.citations){
        const saved=Object.values(input.citations.rows);
        if(input.sort==='current'&&saved.some(r=>r.score!=null))setOrder('current');
        if(input.sort==='citations'&&saved.some(r=>r.count!=null))setOrder('citations');
      }
    }
    const group={papers,target:scoring,version:selected};
    setBatch(group);
    const hits=new Map<string,Entry>();
    const queue=papers.filter(p=>{
      if(!eligible(p,selected))return false;
      if(selected==='signals')return true;
      if(selected==='v1'&&p.impact)return false;
      const cached=isPublic(p)?(p.searchScores?.[selected]??publicScores.current.get(selected+'/'+p.impactRevision))
        :localScores.current.get(selected+'/'+key(p));
      if(cached)hits.set(key(p),{score:cached});
      return isPublic(p)&&!cached;
    });
    setEntries(hits);
    if(enabled)void run(group,queue);
  }

  // A refreshed snapshot may have counts but no usable peer estimates.
  useEffect(() => {
    if ((order === 'current' && !citations.hasScores) || (order === 'citations' && !citations.hasCounts)) {
      setOrder('score');
      setMinimum('');
    }
  }, [order, citations.hasScores, citations.hasCounts]);
  const byCount=order==='citations';
  const byCurrent=order==='current';
  const signals=version==='signals'&&!byCurrent&&!byCount;
  const remaining=rows.filter(p=>eligible(p,version)&&!scoreFor(p));
  const cachedOnly=!!config?.cacheOnly&&version!=='signals';
  const queue=cachedOnly?[]:version==='signals'?remaining:remaining.filter(isPublic);
  const local=cachedOnly||version==='signals'?[]:list(rows).filter(p=>!isPublic(p)&&eligible(p,version)&&!scoreFor(p));
  const done=rows.filter(p=>scoreFor(p)).length;
  const failed=remaining.filter(p=>entries.get(key(p))?.error).length;
  const skipped=rows.filter(p=>!eligible(p,version)).length;
  function toggleAuto(){
    stop();
    preferences.current.auto=!auto;
    setAuto(!auto);
    try{localStorage.setItem(autoKey,auto?'off':'on');}catch{ /* Keep this tab's setting. */ }
    if(auto)citations.stop();
    else if(version!=='signals')citations.resume();
    if(!auto&&batch)void run(batch,queue);
  }
  function includeLocal(){
    if(!batch||!local.length)return;
    const message=t('仅本次搜索，将以下本地论文的标题和摘要发送至 ','For this search only, send these local titles and abstracts to ')+
      batch.target.origin+' · NAIP '+batch.version+'?\n'+t('公开服务会记录输入，请不要发送未公开稿件。','Public services log inputs. Exclude private manuscripts.')+'\n\n'+local.map(p=>p.title).join('\n');
    if(window.confirm(message))void run(batch,local,true);
  }
  function value(p:Paper){
    return byCount?citations.row(p)?.count:byCurrent?citations.row(p)?.score:scoreFor(p)?.score;
  }
  function list(input:Paper[]){
    const visible=minimum===''?input.slice():input.filter(p=>(value(p)??-1)>=Number(minimum));
    if(order!=='default')visible.sort((a,b)=>{
      const x=value(a),y=value(b);
      if(x==null||y==null)return Number(y!=null)-Number(x!=null);
      if(y!==x)return y-x;
      if(byCurrent){
        // The exponential CDF can saturate at 1. Compare the underlying ratios.
        const ratio=(p:Paper)=>(citations.row(p)?.count??0)/(citations.row(p)?.mean||1);
        return ratio(b)-ratio(a);
      }
      return byCount?0:(scoreFor(b)?.rawScore??0)-(scoreFor(a)?.rawScore??0);
    });
    return limit?visible.slice(0,limit):visible;
  }
  function badge(p:Paper){
    return <>{prediction(p)}{citations.badge(p)}</>;
  }
  function prediction(p:Paper){
    const score=scoreFor(p);
    if(version&&score)return <span className="impact-badge" title={version==='signals'?t(score.reason||'摘要要素','Method, evaluation, comparison, quantitative results and limitations'):'NAIP '+version+' · Raw '+score.rawScore.toFixed(4)}>
      <ChartNoAxesColumn size={13} aria-hidden="true"/>{metric(version)} {version==='signals'?Math.round(score.score*5)+'/5':score.score.toFixed(4)}
    </span>;
    const error=entries.get(key(p))?.error;
    return <span className="impact-missing">{active===key(p)?t('评分中…','Scoring…'):
      version==='signals'?(eligible(p,version)?t('未评分','Unscored'):t('缺少完整标题或摘要','Missing title or abstract')):
      error||unavailable(p)||(!isPublic(p)?t('仅本地','Local only'):t('未评分','Unscored'))}</span>;
  }
  function changeVersion(next:Version){
    setMinimum('');
    preferences.current.preferred=next;
    setPreferred(next);
    if(next==='signals')citations.stop();
    else if(auto)citations.resume();
    if(batch)accept(batch.papers,batch.target,undefined,true);
  }
  const options=config&&version?<div className="search-scoring-options">
    {cachedOnly?<span className="score-toggle">{t('已缓存评分','Cached scores')}</span>:<label className="score-toggle"><input type="checkbox" checked={auto} onChange={toggleAuto}/>
      {t('自动评分','Auto-score')}</label>}
    <select aria-label={t('评分模型','Scoring model')} value={version} onChange={e=>changeVersion(e.target.value as Version)}>
      {config.versions.map(v=><option key={v} value={v}>NAIP {v} · {metric(v)}</option>)}
      <option value="signals">{t('本地规则 · 摘要要素','Local rules · Abstract signals')}</option>
    </select>
    <span className="score-privacy">{cachedOnly?
      t('仅显示已缓存的预测和引用数据。','Showing saved predictions and citation data only.'):version==='signals'?
      t('仅在浏览器统计方法、评测、对照、量化结果和局限或消融。计数不代表影响力。','Counts mentions of methods, evaluation, comparisons, metrics and limitations in your browser.'):auto?
      t('仅发送公开 arXiv 标题和摘要至 ','Only public arXiv titles and abstracts go to ')+
        (config.origin.endsWith('.hf.space')?t('Hugging Face（会记录输入）','Hugging Face (logs inputs)'):config.origin):
      t('检索时不调用模型','No automatic model calls')}
      {auto&&!config.cacheOnly&&version!=='signals'&&t('。引用查询仅向文献库发送检索词和公开 arXiv 编号。','. Citation lookups send only the search term and public arXiv IDs to the index.')}
    </span>
  </div>:null;

  const controls=batch&&rows.length>0?<div className="search-scoring-controls">
    <div className="score-progress">
      <span role="status">{active&&<Loader2 size={13} className="spin" aria-hidden="true"/>}
        {t('已评分','Scored')} {done}/{rows.length}
        {failed>0&&' · '+failed+t(' 篇失败',' failed')}
        {skipped>0&&' · '+skipped+t(' 篇跳过',' skipped')}
      </span>
      {blocked&&<span className="score-warning">{blocked}
        <button type="button" onClick={()=>changeVersion('signals')}>{t('改用本地规则','Use local rules')}</button>
      </span>}
      {active?<button type="button" onClick={stop}>{t('暂停','Pause')}</button>:<>
        {queue.length>0&&<button type="button" onClick={()=>void run(batch,queue)}>
          {failed?t('重试未评分项','Retry unscored'):t('评分剩余结果','Score remaining')} ({queue.length})</button>}
        {local.length>0&&<button type="button" onClick={includeLocal}>{t('评分本地结果','Score local results')} ({local.length})</button>}
      </>}
    </div>
    <div className="score-filters">
      <select aria-label={t('排序','Sort')} value={order} onChange={e=>{
        const next=e.target.value as Order;
        if(byCount||byCurrent||next==='current'||next==='citations')setMinimum('');
        setOrder(next);
      }}>
        <option value="score">{metric(batch.version)} ↓</option>
        {citations.hasScores&&<option value="current">{t('当前影响力估算','Observed estimate')} ↓</option>}
        {citations.hasCounts&&<option value="citations">{t('被引次数','Citations')} ↓</option>}
        <option value="default">{t('检索顺序','Search order')}</option>
      </select>
      <select aria-label={byCount?t('最低被引次数','Minimum citations'):byCurrent?t('最低当前影响力','Minimum observed estimate'):t('最低分','Minimum score')}
        value={minimum} onChange={e=>setMinimum(e.target.value)}>
        <option value="">{byCount?t('不限引用','Any citations'):t('不限分数','All scores')}</option>
        <option value="0">{byCount?t('仅已收录','Indexed only'):t('仅已评分','Scored only')}</option>
        {(byCount?['1','5','10','20','50','100','500','1000']:signals?['0.2','0.4','0.6','0.8','1']:['0.1','0.2','0.3','0.4','0.5','0.6','0.7','0.8','0.9']).map(n=>
          <option value={n} key={n}>≥ {signals?Math.round(Number(n)*5)+'/5':n}</option>)}
      </select>
      <select aria-label={t('显示数量','Result limit')} value={limit} onChange={e=>setLimit(Number(e.target.value))}>
        <option value={0}>{t('全部','All')}</option>
        {[3,5,10].map(n=><option value={n} key={n}>{t('前 ','Top ')}{n}{t(' 篇','')}</option>)}
      </select>
    </div>
    {citations.controls}
  </div>:null;

  return {reset,accept,list,badge,options,controls,ready:!!batch,filtered:minimum!=='',clearFilter:()=>setMinimum('')};
}
