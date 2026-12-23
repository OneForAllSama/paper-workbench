import type {Preview} from './IntegrityVerification';
import {t} from './i18n';
import {AlertTriangle,Check,Minus,ArrowUpRight} from 'lucide-react';

type Notice={type:string,date?:string,doi?:string};
type Entry={doi?:string,title?:string,status:'notice'|'clear'|'missing'|'unmatched'|'unavailable',source?:string,notices:Notice[]};
export type Records={target:Entry,references:Entry[],checkedAt:string,
  refIntegrity?:{status:string,total?:number,checked?:number,flagged?:number,references:Entry[]}};
export type Audit={title?:string,pageCount?:number,scope:string,checkedAt:string,truncated:boolean,pdfIssue?:string,pdfReason?:string,pdfSource?:'arxiv'|'cache'|'library'|'file',
  analysis:{doi?:string,referenceDois:string[],signals:{key:string,evidence?:string}[],
    metrics:{evidence:string,expected:number,reported:number,mismatch:boolean}[],metricsSkipped:number,
    averages?:{label:string,values:number[],expected:number,reported:number,mismatch:boolean,evidence:string}[],
    deltas?:{label:string,from:number,to:number,expected:number,reported:number,mismatch:boolean,evidence:string}[],
    observations?:{label:string,value:string,evidence:string}[],
    settings?:{key:string,value:string,evidence:string,ambiguous:boolean}[],settingsTruncated?:boolean,
    configs:{key:string,paper:string,code:string,mismatch:boolean}[]},
  binaryEvidence?:{status:string,values?:Record<string,number>,evidence?:string,inconsistent?:boolean},
  figures?:{previews?:Preview[],status:string,scanned:number,truncated:boolean,duplicates:{a:string,b:string,kind:string}[],
    ai?:{status:string,scores:{image:string,score:number}[]},elies?:{status:string,pairs:number|null,checked?:number,checkedPairs?:number,attemptedPairs?:number,matches?:{a:string,b:string}[]}},
  paperdiff?:{status:string,detail?:string,counts?:{match:number,conflict:number,ambiguous:number,missingCode:number,missingPaper:number}},
  metacheck?:{status:string,checks:{key:string,detail:string}[]}};
export type BinaryTest={status:string,inconsistent?:boolean,checkedAt:string,values:Record<string,number>};
export type Findings={audit?:Audit,records?:Records,binary?:BinaryTest};

const matched=(r:Entry)=>r.status==='notice'||r.status==='clear';
export function summarize({audit:a,records:r,binary}:Findings){
  const f=a?.figures, data=a?.analysis, refs=r?.refIntegrity;
  const notice=r?.target.status==='notice';
  const refNotice=!!refs?.flagged || r?.references.some(x=>x.status==='notice') || refs?.references.some(x=>x.status==='notice');
  const duplicate=!!f?.duplicates?.length || !!f?.elies?.pairs;
  const issue=!!binary?.inconsistent||!!a?.binaryEvidence?.inconsistent||!!data?.deltas?.some(x=>x.mismatch)||!!data?.averages?.some(x=>x.mismatch)||!!a?.paperdiff?.counts?.conflict||!!data?.configs.some(x=>x.mismatch)||!!data?.metrics.some(x=>x.mismatch);
  const evidence=[r&&matched(r.target),refs?.checked||r?.references.some(matched),a?.scope==='text',
    a&&checkCount(a)>0||binary?.status==='ok',data?.configs.length||a?.paperdiff?.counts?.match||a?.paperdiff?.counts?.conflict,(f?.scanned??0)>1||f?.elies?.checked,f?.ai?.scores.length||f?.previews?.some(p=>Object.values(p.results||{}).some(v=>v.status==='ok'))];
  return {notice,refNotice,review:!!(notice||refNotice||duplicate||issue),
    covered:evidence.filter(Boolean).length,total:evidence.length,
    reproducible:data?.signals.filter(s=>s.evidence).length??0};
}

function Doi({doi}:{doi:string}){
  return <a target="_blank" rel="noreferrer" href={'https://doi.org/'+doi.split('/').map(encodeURIComponent).join('/')}>{doi}<ArrowUpRight size={12}/></a>;
}
function noticeLabel(type:string){
  const names:Record<string,string>={retraction:t('撤稿','Retraction'),withdrawal:t('撤回','Withdrawal'),
    correction:t('更正','Correction'),expression_of_concern:t('关注声明','Expression of concern'),
    erratum:t('勘误','Erratum'),retracted:t('撤稿','Retraction')};
  const key=type.toLowerCase().replace(/[ -]/g,'_');
  return Object.hasOwn(names,key)?names[key]:type;
}
function RecordItem({item}:{item:Entry}){
  const labels={clear:t('本次未查到更新通告','No updates found'),notice:t('有公开通告','Public notice'),
    unavailable:t('查询不可用','Lookup unavailable'),unmatched:t('未匹配到唯一的发表记录','No unique publication match'),
    missing:t('缺少可查的标识符','No identifier available')};
  return <div className="ic-record">
    <span className={item.status==='notice'?'ic-alert':''}>{item.source&&item.source+' · '}{labels[item.status]}</span>
    {item.title&&<div>{item.title}</div>}{item.doi&&<Doi doi={item.doi}/>}
    {item.notices.map((n,i)=><div key={i} className="ic-alert"><AlertTriangle size={13}/> {noticeLabel(n.type)} {n.date} {n.doi&&<Doi doi={n.doi}/>}</div>)}
  </div>;
}
export function RecordEvidence({records:r}:{records:Records}){
  const refs=r.refIntegrity;
  const found=r.references.filter(matched);
  return <>
    <RecordItem item={r.target}/>
    {!!r.references.length&&<details><summary>{t('参考文献 DOI 匹配','Reference DOI matches')} {found.length}/{r.references.length} · {t('有通告','With notices')} {found.filter(x=>x.status==='notice').length}</summary>
      {r.references.map((item,i)=><RecordItem item={item} key={i}/>)}</details>}
    {refs&&<div className="ic-record">RefIntegrity · {refs.status==='ok'?
        <>{t('核对引用','References checked')} {refs.checked??'—'}/{refs.total??'—'} · {t('引用有标记','Flagged references')} {refs.flagged??'—'}</>:
        refs.status==='unavailable'?t('暂不可用','Unavailable'):t('没有匹配的引用记录','No reference list matched')}
      {!!refs.flagged&&refs.flagged>refs.references.length&&<small>{t('仅列出前 50 条标记。','Showing the first 50 flagged references.')}</small>}
      {refs.references.map((item,i)=><RecordItem item={item} key={i}/>)}</div>}
    <small>{new Date(r.checkedAt).toLocaleString()} · {t('收录与匹配可能不完整。核对题名和版本后再使用。','Coverage varies. Verify the title and version.')}</small>
  </>;
}
const percent=(n:number)=>(n*100).toFixed(2)+'%';
export function checkCount(a:Audit){
  return a.analysis.metrics.length+(a.analysis.averages?.length||0)+(a.analysis.deltas?.length||0)+(a.binaryEvidence?.status==='ok'?1:0);
}

export function CheckSummary({audit:a,pending}:{audit?:Audit,pending?:string}){
  const text=a?.scope==='text'||a?.scope==='excerpt';
  const waiting=pending&&!text;
  const idle=waiting?t('等待读取','Waiting for text'):a?.pdfIssue?t('缺少正文','No full text'):t('待核查','Not run');
  const count=a?checkCount(a):0;
  const figures=a?.figures;
  const rows=[
    {id:'signals',name:t('复现信息','Reproducibility'),available:text,
      value:text?summarize({audit:a}).reproducible+'/7 '+t('项有线索','found'):idle},
    {id:'metrics',name:t('实验一致性','Consistency'),available:text,
      value:!text?idle:pending==='metrics'?t('正在核算','Checking'):count?count+t(' 组已核算',' checked'):
        a?.analysis.settings?.length?a.analysis.settings.length+t(' 条参数',' settings'):t('无可核算组合','No comparable values')},
    {id:'figures',name:t('图片检测','Figures'),available:!!figures,
      value:figures?.scanned?figures.scanned+t(' 个区域',' regions'):figures?.status==='empty'?t('未提取到图片','No figures'):
        figures?t('未完成','Incomplete'):pending?(waiting?t('等待读取','Waiting for PDF'):t('检测中…','Scanning…')):
        a?.pdfIssue==='missing'?t('缺少 PDF','No PDF'):t('待核查','Not run')},
  ];
  if(a?.metacheck||pending==='metacheck'){
    const result=a?.metacheck;
    rows.push({id:'metacheck',name:'Metacheck',available:!!result,
      value:!result?t('正在核查…','Checking…'):result.status==='ok'?result.checks.length+t(' 项摘要',' summaries'):t('未完成','Incomplete')});
  }
  return <div className="ic-results">
    {rows.map(row=><button key={row.id} type="button" disabled={!row.available}
      onClick={event=>event.currentTarget.closest('.ic-content')?.querySelector('#ic-'+row.id)?.scrollIntoView({block:'start'})}>
      <strong>{row.name}{row.available&&' ↓'}</strong><span>{row.value}</span>
    </button>)}
  </div>;
}

function AverageEvidence({items}:{items:NonNullable<Audit['analysis']['averages']>}){
  const flagged=items.filter(x=>x.mismatch), matched=items.filter(x=>!x.mismatch);
  const row=(m:typeof items[number],i:number)=><div key={i} className="ic-record">
    <strong className={m.mismatch?'ic-alert':''}>{m.label} · {m.mismatch?t('均值需复核','Review mean'):t('均值相符','Mean matches')}</strong>
    <div>{m.values.length}{t(' 项准确率均值',' accuracies averaged')} {m.expected} · {t('表中报告','Reported')} {m.reported}</div>
    <details><summary>{t('查看计算依据','Calculation details')}</summary>
      <p>({m.values.join(' + ')}) / {m.values.length} ≈ {m.expected}</p>
      <small>{m.evidence}</small>
    </details>
  </div>;
  return <>
    {flagged.map(row)}
    {matched.length>0&&<details><summary>{t('舍入范围内相符的表格均值','Table means within rounding tolerance')} · {matched.length}</summary>{matched.map(row)}</details>}
    <small>{t('按表注对准确率列取算术平均，排除困惑度。请核对列对齐和平均口径。','Averages use the accuracy columns specified in the caption and exclude perplexity. Verify column alignment and aggregation.')}</small>
  </>;
}

export function MetacheckEvidence({audit:{metacheck}}:{audit:Audit}){
  if(!metacheck)return null;
  const labels:Record<string,string>={
    marginal:t('边缘显著性','Marginal significance'),stat_check:t('统计检验与 p 值','Statistical tests and p-values'),
    stat_p_exact:t('精确 p 值','Exact p-values'),stat_p_nonsig:t('不显著结果','Non-significant results'),
    stat_effect_size:t('效应量','Effect size'),ethics_check:t('伦理声明','Ethics statements'),
  };
  const {checks,status}=metacheck;
  return <section id="ic-metacheck">
    <h3>Metacheck · {t('统计与伦理','Statistics and ethics')} <b>{status==='ok'?checks.length+' / '+Object.keys(labels).length:t('未完成','Incomplete')}</b></h3>
    {status==='ok'?<>
      <small>{t('数字为返回摘要的模块数。请对照原文核实，缺少统计报告的论文可能没有适用结果。','The count reflects modules that returned summaries. Check against the paper. Some statistical tests may not apply.')}</small>
      {checks.map(c=><div className="ic-record" key={c.key}><strong>{labels[c.key]||c.key}</strong><div>{c.detail}</div></div>)}
    </>:<p role="status">{t('未收到可用的统计报告。请确认本机 Metacheck 和 GROBID 正在运行后重试。','No usable report. Check that local Metacheck and GROBID are running, then retry.')}</p>}
  </section>;
}

export function TextEvidence({audit:a}:{audit:Audit}){
  const labels:Record<string,string>={pseudo:t('伪代码','Pseudocode'),code:t('代码链接','Code link'),data:t('数据集','Datasets'),
    splits:t('数据划分','Data splits'),dependencies:t('软件依赖','Software'),hardware:t('硬件配置','Hardware'),setup:t('实验设置','Setup')};
  const {signals,metrics,metricsSkipped,configs,deltas=[],observations=[]}=a.analysis;
  const b=a.binaryEvidence;
  if(a.scope==='missing'||(a.scope==='abstract'&&!signals.some(s=>s.evidence)))return null;
  const counts=a.paperdiff?.counts;
  return <>
    <section id="ic-signals">
      <h3>{a.scope==='abstract'?t('摘要中的复现线索','Clues in the abstract'):t('复现信息','Reproducibility evidence')} {a.scope==='text'&&<b>{summarize({audit:a}).reproducible}/7</b>}</h3>
      {a.scope==='abstract'&&<small>{t('尚未核查全文，以下只列摘要中已找到的线索。','Only matches in the abstract are shown. Full text has not been checked.')}</small>}
      <div className="ic-signals">{signals.filter(s=>a.scope!=='abstract'||s.evidence).map(s=><span key={s.key} className={s.evidence?'hit':''}>
        {s.evidence?<Check size={13}/>:<Minus size={13}/>}{labels[s.key]||s.key}</span>)}</div>
      <small>{t('仅统计可见文本中的线索。缺失项可能在附录中，检出链接也不保证能复现。','Textual indicators only. Missing details may be in an appendix. Links do not guarantee reproducibility.')}</small>
      {signals.some(s=>s.evidence)&&<details><summary>{t('查看原文片段','View matching passages')}</summary>
        {signals.filter(s=>s.evidence).map(s=><p key={s.key}><strong>{labels[s.key]} · </strong>{s.evidence}</p>)}</details>}
    </section>
    {a.scope!=='abstract'&&<section id="ic-metrics">
      <h3>{t('实验一致性','Experiment consistency')}<b>{checkCount(a)?checkCount(a)+t(' 组已核算',' checked'):t('已扫描','Scanned')}</b></h3>
      {!!a.analysis.averages?.length&&<AverageEvidence items={a.analysis.averages}/>}
      {deltas.map((m,i)=><div className="ic-record" key={i}>
        <strong className={m.mismatch?'ic-alert':''}>{m.label} · {m.mismatch?t('需核对差值','Review change'):t('差值相符','Change matches')}</strong>
        <div>{m.to} − {m.from} = {m.expected} · {t('报告增量','Reported gain')} {m.reported}</div>
        <small>{m.evidence}</small>
      </div>)}
      {b&&<div className="ic-record"><strong className={b.inconsistent?'ic-alert':''}>mlscorecheck · {b.status!=='ok'?
        t('自动核算未完成','Automatic check incomplete'):b.inconsistent?t('指标无法同时成立，请复核','Incompatible metrics, review needed'):
        t('指定容差下存在可行的混淆矩阵','Compatible within tolerance')}</strong>
        {b.values&&<div>{t('正例','Positive')} {b.values.p} · {t('负例','Negative')} {b.values.n} · {t('容差','Tolerance')} {b.values.eps}</div>}
        <small>{b.evidence}</small></div>}
      {!checkCount(a)&&<p>{t('没有找到可直接核算的同组指标或明确的增量。此项暂时无法判断。','No comparable metrics or explicit score changes found. Consistency is undetermined.')}</p>}
      {!!observations.length&&<details><summary>{t('原文提及的指标（可能含基线，仅供查阅）','Metric mentions, including possible baselines')} · {observations.length}</summary>
        {observations.map((o,i)=><p key={i}><strong>{o.label} · {o.value}</strong> · {o.evidence}</p>)}
      </details>}
      {!!a.analysis.settings?.length&&<>
        <strong>{t('原文训练参数','Training settings in the paper')}</strong>
        <div className="ic-params">{a.analysis.settings.map((s,i)=><details key={i}>
          <summary>{s.key} · {s.value}{s.ambiguous&&<span> · {t('多组取值','Multiple values')}</span>}</summary><p>{s.evidence}</p>
        </details>)}</div>
        <small>{t('点击参数查看原文。不同任务可能使用不同配置，多组取值不直接判为冲突。','Expand to review each passage. Multiple settings may refer to different tasks.')}</small>
        {a.analysis.settingsTruncated&&<small>{t('部分参数未展开。','Some settings were omitted.')}</small>}
      </>}
      {metrics.map((m,i)=><div key={i} className="ic-record">
        <strong className={m.mismatch?'ic-alert':''}>{m.mismatch?t('需核对计算口径','Check definitions'):t('数值相符','Consistent within rounding')}</strong>
        <div>{t('计算 F1','Computed F1')} {percent(m.expected)} · {t('报告 F1','Reported F1')} {percent(m.reported)}</div>
        <small>{m.evidence}</small></div>)}
      {!!metricsSkipped&&<small>{t('跳过不可直接比较的组合','Incomparable cases skipped')} · {metricsSkipped}</small>}
      {!!metrics.length&&<small>{t('需确认同一测试集、相同正类与统计方式。平均值可能不满足单次计算公式。','Check the split, positive class and averaging method. Means can differ from single-run values.')}</small>}
      <small>{t('只核算原文中条件明确的数字。提取参数和指标不代表已复现实验。','Only comparable figures are checked. Extracting values does not reproduce an experiment.')}</small>
      {configs.map((c,i)=><div className="ic-record" key={i}><strong className={c.mismatch?'ic-alert':''}>{c.key} · {c.mismatch?t('需核对','Review'):t('一致','Match')}</strong>
        <div>{t('论文','Paper')} {c.paper} · {t('配置','Config')} {c.code}</div></div>)}
      {a.paperdiff&&<p>paperdiff · {counts?<strong className={counts.conflict?'ic-alert':''}>
        {t('一致','Matches')} {counts.match} · {t('差异','Differences')} {counts.conflict} · {t('歧义','Ambiguous')} {counts.ambiguous}
        {' · '}{t('仅论文','Paper only')} {counts.missingCode} · {t('仅配置','Config only')} {counts.missingPaper}</strong>:
        a.paperdiff.detail||t('未完成，请检查配置格式。','Incomplete. Check the config format.')}</p>}
      {counts&&<small>{t('paperdiff 统计全文中出现的参数条目，同一参数可能跨实验重复出现。','paperdiff counts mentions, including repeated values across experiments.')}</small>}
    </section>}
  </>;
}
export function FigureEvidence({audit}:{audit:Audit}){
  const f=audit.figures;
  const names:Record<string,string>={'same':t('相似','Similar'),'mirror-x':t('水平翻转','Horizontal flip'),
    'mirror-y':t('垂直翻转','Vertical flip'),'rotate-180':t('旋转 180°','180° rotation')};
  if(!f)return null;
  const scores=f.ai?.scores||[];
  return <section id="ic-figures"><h3>{t('科研图片','Scientific figures')}</h3>
    {f.scanned?<><p>{t('检查区域','Regions scanned')} {f.scanned} · {f.scanned>1?t('整图相似候选 ','Similar regions ')+f.duplicates.length:t('区域不足，无法两两比对','Insufficient regions for comparison')}
      {f.truncated&&t(' · 部分扫描',' · Partial scan')}</p>
      {f.duplicates.map((d,i)=><div key={i} className="ic-alert">{d.a} ↔ {d.b} · {names[d.kind]||d.kind}</div>)}
      <small>{t('仅检查可提取的图片区域，重复使用图例或图标可能是合理的。','Only extractable regions are examined. Repeated legends or icons can be intentional.')}</small></>:
      <p>{f.status==='empty'?t('未提取到适合比较的图片。','No comparable images were extracted.'):t('本次图片扫描未完成。','Image scan incomplete.')}</p>}
    {f.elies&&f.elies.status!=='off'&&<p>ELIES · {!!f.elies.attemptedPairs&&<>{t('已比对','Comparisons')} {f.elies.checkedPairs}/{f.elies.attemptedPairs} · </>}{f.elies.status==='insufficient'?t('特征点不足','Insufficient keypoints'):f.elies.pairs===null?t('未完成','Incomplete'):t('局部相似候选 ','Local similarity candidates ')+f.elies.pairs}</p>}
    {f.elies?.matches?.map((pair,i)=><div key={i} className="ic-alert">{pair.a===pair.b?
        <>{pair.a} · {t('图内局部相似','Within-image similarity')}</>:
        <>{pair.a} ↔ {pair.b} · {t('跨图局部相似','Similarity across images')}</>}</div>)}
    {!!f.elies?.matches?.length&&<small>{t('页码后的编号指提取区域。请对照原图检查坐标轴、图例与重复结构。','Numbers refer to extracted regions on each page. Compare axes, legends and repeated structures against the original.')}</small>}
    {scores.length?<details open><summary>{t('本机模型 Community Forensics','Local · Community Forensics')} · {scores.length} / {f.scanned} · {t('最高模型分数','Highest score')} {percent(Math.max(...scores.map(s=>s.score)))}</summary>
      {scores.map((s,i)=><div key={i}>{s.image} · {percent(s.score)}</div>)}
      <small>{t('本机模型分数不能当作 AI 生成概率。科研图表、示意图和压缩图片尤其容易误判。','Community Forensics model confidence. Scientific or compressed images may be misclassified.')}</small>
    </details>:<small>{t('本机模型 Community Forensics','Local · Community Forensics')} · {f.ai?.status==='unavailable'?t('服务不可用','Unavailable'):t('未检测','Not checked')}</small>}
  </section>;
}
