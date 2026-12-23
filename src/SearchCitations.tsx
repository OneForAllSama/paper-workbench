import {useEffect, useRef, useState} from 'react';
import {api, type Paper} from './types';
import {t} from './i18n';
import {ApiRequestError} from './selection-errors';

type Row = {
  id?:string; count:number|null; date?:string|null; score:number|null;
  n:number; mean?:number|null; from?:string; to?:string; partial?:boolean; reason?:string|null;
};
type Snapshot = {
  provider:string; topic:string; asOf:string; fetchedAt:string; complete:boolean;
  fresh:boolean; sampled?:boolean; rows:Record<string,Row>;
};
export type CitationSearch = {citationSource?:string; citations?:Snapshot};
type Selection = {query:string; provider:string; cacheOnly:boolean};

function display(score:number) {
  if (score>=0.99995) return '>0.9999';
  if (score>0 && score<0.00005) return '<0.0001';
  return score.toFixed(4);
}

function missing(row:Row) {
  switch(row.reason) {
    case 'small-sample': return t('同期样本不足 20 篇','Fewer than 20 peers');
    case 'zero-mean': return t('同期均值为零','Zero peer mean');
    case 'no-date': return t('缺少有效发表日期','No valid publication date');
    case 'incomplete': return t('对照数据不完整','Incomplete peer data');
    default: return t('暂无引用数据','Citations unavailable');
  }
}

export function useSearchCitations(discover:boolean) {
  const [selection,setSelection]=useState<Selection>();
  const [data,setData]=useState<Snapshot>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [details,setDetails]=useState(false);
  const job=useRef<AbortController|null>(null);
  useEffect(()=>()=>{job.current?.abort();},[discover]);

  function stop() {
    job.current?.abort();
    job.current=null;
    setBusy(false);
  }
  function reset() {
    stop();
    setSelection(undefined);
    setData(undefined);
    setError('');
    setDetails(false);
  }
  async function load(group:Selection,refresh=false) {
    if(group.cacheOnly)return;
    stop();
    setError('');
    setBusy(true);
    const controller=new AbortController();
    job.current=controller;
    const {signal}=controller;
    try {
      const result=await api<Snapshot>('/search/citations',{
        method:'POST',signal,body:JSON.stringify({query:group.query,refresh}),
      });
      if(signal.aborted)return;
      if(result.provider!==group.provider || !result.rows)throw new Error('Invalid source');
      setData(result);
    } catch (e) {
      if(signal.aborted)return;
      setError(e instanceof ApiRequestError&&e.status===429
        ? t('引用服务繁忙，请稍后重试','Citation service busy. Try again later.')
        : t('引用更新失败','Could not update citations'));
    } finally {
      if(!signal.aborted)stop();
    }
  }
  function accept(input:CitationSearch & {query:string}, cacheOnly:boolean, auto:boolean) {
    if(!input.citationSource)return;
    const group={query:input.query,provider:input.citationSource,cacheOnly};
    setSelection(group);
    setData(input.citations);
    if(auto&&!input.citations?.fresh)void load(group);
  }
  function resume() {
    if(selection&&!data?.fresh&&!busy)void load(selection);
  }
  function row(p:Paper) {
    return p.searchScoreId ? data?.rows[p.searchScoreId] : undefined;
  }
  function badge(p:Paper) {
    const r=row(p);
    if(!r)return null;
    if(r.count==null)return <span className="citation-missing">{missing(r)}</span>;
    const recordUrl=data?.provider==='OpenAlex' && r.id && /^https:\/\/openalex\.org\/W\d+$/.test(r.id) ? r.id :
      data?.provider==='Semantic Scholar' && r.id && /^[a-f0-9]{40}$/i.test(r.id) ? 'https://www.semanticscholar.org/paper/'+r.id : null;
    const summary=r.mean!=null
      ? t('数据库发表日 ','Indexed date ')+r.date+' · '+r.from+' – '+r.to+' · '+r.n+
        t(' 篇对照，平均被引 ',' peers, mean ')+r.mean.toFixed(3)
      : '';
    return <>
      <span className="citation-count">{t('被引 ','Citations ')}{r.count}</span>
      {r.score==null?<span className="citation-missing">{missing(r)}</span>:
        <span className="citation-badge" title={summary}>
          {t('当前影响力估算 ','Observed estimate ')}{display(r.score)}
        </span>}
      {r.partial&&<span className="citation-missing">{t('同期窗口未满','Partial window')}</span>}
      {details&&<span className="citation-detail">
        {summary}
        {recordUrl&&<a href={recordUrl} target="_blank" rel="noopener noreferrer" onClick={e=>e.stopPropagation()}
          onKeyDown={e=>e.stopPropagation()}>{t('查看收录记录 ↗','View source ↗')}</a>}
      </span>}
    </>;
  }
  const rows=Object.values(data?.rows??{});
  const matched=rows.filter(r=>r.count!=null).length;
  const controls=selection&&(!selection.cacheOnly||data)?<div className="citation-bar">
    <div className="citation-status">
      <span role="status">
        {selection.provider}
        {data&&<> · {t('已查到引用 ','Citation counts ')}{matched}/{rows.length} · {t('截至 ','As of ')}
          <time dateTime={data.fetchedAt} title={new Date(data.fetchedAt).toLocaleString()}>{data.asOf}</time></>}
        {busy&&' · '+t('正在查询引用及同期论文…','Loading citations and peers…')}
        {error&&' · '+error+(data?t('，沿用上次结果','. Showing saved results.'):'')}
        {data&&!data.complete&&' · '+t('对照数据不完整，仅显示引用量','Incomplete cohort. Counts only.')}
      </span>
      {!selection.cacheOnly&&!busy&&<button type="button" onClick={()=>void load(selection,true)}>
        {data?t('更新引用','Refresh citations'):t('查询引用','Get citations')}
      </button>}
      {data&&<button type="button" aria-expanded={details} onClick={()=>setDetails(!details)}>
        {details?t('收起计算依据','Hide calculation'):t('查看计算依据','How it works')}
      </button>}
    </div>
    {!selection.cacheOnly&&!data&&!busy&&<span>{t('仅发送检索词和公开 arXiv 编号。','Only the search term and public arXiv IDs are sent.')}</span>}
    {details&&data&&<p className="citation-explainer">
      {t('以搜索词“','Using “')}{data.topic}{t('”为主题，按数据库发表日前后各 6 个月选取 20–1,000 篇其他论文。','” as the topic, we compare 20–1,000 other papers published within ±6 months of the indexed date. ')}
      {data.sampled&&t('该主题使用随机抽样。','This topic uses random sampling. ')}
      {t('当前影响力估算 = 1 − exp(−累计被引次数 / 同期平均被引次数)。参照 NAIP v1 的同期指标，独立于标题和摘要预测。新论文的窗口截至查询日，数据库收录可能滞后。','Estimate = 1 − exp(−citations / peer mean). This approximates NAIP v1’s same-period metric independently of its title and abstract prediction. Recent windows end on the query date. Indexing can lag.')}
    </p>}
  </div>:null;
  return {accept,reset,resume,stop,row,badge,controls,hasCounts:matched>0,hasScores:rows.some(r=>r.score!=null)};
}
