import {useEffect, useRef, useState} from 'react';
import {ChartNoAxesColumn, Loader2, X} from 'lucide-react';
import {t, useLocale} from './i18n';
import {api, type ImpactPrediction, type Paper} from './types';
import {ApiRequestError} from './selection-errors';
import './paper-impact.css';

export type ImpactUpdate = (paper: Paper, impact: ImpactPrediction) => void;

export function unavailable(paper: Paper) {
  switch (paper.impactUnavailable) {
    case 'configuration': return t('请检查自托管 NAIP API 地址', 'Check the self-hosted NAIP API address');
    case 'excerpt': return t('只有正文片段，请先提取摘要', 'Only an excerpt. Extract the abstract first.');
    case 'title': return t('标题不足 3 个词', 'Title needs at least 3 words');
    case 'abstract': return t('请补全原文摘要，至少 50 个词', 'Original abstract needs at least 50 words');
    case 'language': return t('仅支持英文和 ASCII 符号', 'English with ASCII symbols only');
    case 'length': return t('标题和摘要过长', 'Title and abstract are too long');
  }
  return paper.impactRevision ? '' : t('请刷新列表', 'Refresh this list');
}

export function failure(error: unknown, custom: boolean) {
  const status = error instanceof ApiRequestError ? error.status : 0;
  if (status === 409 || status === 404) return t('条目已变更或过期，请刷新列表', 'Paper changed or expired. Refresh the list.');
  if (custom && status === 429) return t('请求受限，请稍后重试', 'Rate limited. Retry later.');
  if (custom && status === 503) return t('请检查自托管 API 密钥', 'Check your self-hosted API key.');
  if (status === 429) return t('请求受限，请稍后重试或检查 ZeroGPU 配额', 'Rate limited. Retry later or check your ZeroGPU quota.');
  if (status === 503) return t('请检查本机的 Hugging Face 令牌', 'Check your local Hugging Face token.');
  if (status === 504) return t('预测超时', 'Prediction timed out');
  if (status === 500) return t('本地保存失败', 'Local save failed');
  return t('预测服务暂不可用', 'Prediction service unavailable');
}

export function ImpactBadge({paper, showMissing = false}: {paper: Paper; showMissing?: boolean}) {
  const {t} = useLocale();
  const impact = paper.impact;
  if (!impact) return showMissing ? <span className="impact-missing">
    {unavailable(paper) || t('未评分', 'Unscored')}
  </span> : null;
  const hint = t('NAIP v1 预测的学术影响力，仅供筛选参考', 'NAIP v1 estimate of academic impact for triage only');
  return <span className="impact-badge" title={hint + ' · Raw ' + impact.rawScore.toFixed(4)}>
    <ChartNoAxesColumn size={13} aria-hidden="true"/>{t('影响力', 'Impact')} {impact.score.toFixed(4)}
  </span>;
}

type ImpactProps = {papers: Paper[]; onScored: ImpactUpdate; onRank: () => void};
type Row = {paper: Paper; selected: boolean; error?: string};

export function ImpactAction({papers, onScored, onRank}: ImpactProps) {
  const {t} = useLocale();
  // Keep the reviewed set fixed even if the list reorders during scoring.
  const [snapshot, setSnapshot] = useState<Paper[] | null>(null);
  return <>
    <button type="button" className="impact-action" onClick={() => setSnapshot(papers)}>
      <ChartNoAxesColumn size={15}/>{t('预测影响力', 'Predict impact')}
    </button>
    {snapshot && <ImpactDialog papers={snapshot} onScored={onScored} onRank={onRank} onClose={() => setSnapshot(null)}/>}
  </>;
}

function ImpactDialog({papers, onScored, onRank, onClose}: ImpactProps & {onClose: () => void}) {
  const {t} = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const job = useRef<AbortController | null>(null);
  const [rows, setRows] = useState<Row[]>(() => papers.map(paper => ({
    paper, selected: !paper.impact && !unavailable(paper),
  })));
  const [active, setActive] = useState('');
  const [started, setStarted] = useState(false);
  const queue = rows.filter(row => row.selected && !row.paper.impact);
  const scored = rows.filter(row => row.paper.impact).length;
  const skipped = rows.filter(row => unavailable(row.paper)).length;
  const eligible = rows.length - scored - skipped;
  const running = !!active;
  const origin = papers[0]?.impactOrigin;
  const invalidTarget = papers.some(p => p.impactOrigin !== origin || p.impactUnavailable === 'configuration');
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { job.current?.abort(); element.close(); };
  }, []);

  function stop() {
    job.current?.abort();
    job.current = null;
    setActive('');
  }
  function close() {
    stop();
    onClose();
  }
  function patch(id: string, changes: Partial<Row>) {
    setRows(current => current.map(row => row.paper.id === id ? {...row, ...changes} : row));
  }

  async function run() {
    if (job.current || !queue.length || invalidTarget) return;
    const controller = new AbortController();
    job.current = controller;
    setStarted(true);
    try {
      for (const {paper} of queue) {
        if (controller.signal.aborted) return;
        setActive(paper.id);
        patch(paper.id, {error: undefined});
        try {
          const {impact} = await api<{impact: ImpactPrediction}>(`/papers/${encodeURIComponent(paper.id)}/impact`, {
            method: 'POST', signal: controller.signal,
            body: JSON.stringify({consent: true, revision: paper.impactRevision}),
          });
          if (controller.signal.aborted) return;
          patch(paper.id, {paper: {...paper, impact}, selected: false});
          onScored(paper, impact);
        } catch (error) {
          if (controller.signal.aborted) return;
          patch(paper.id, {error: failure(error, !!origin)});
          // Avoid sending a whole batch to a rate-limited or unreachable service.
          if (!(error instanceof ApiRequestError) || [429, 502, 503, 504].includes(error.status)) break;
        }
      }
    } finally {
      if (job.current === controller) stop();
    }
  }

  return <dialog className="folder-dialog impact-dialog" ref={dialog} aria-label={t('预测学术影响力','Predict academic impact')}
    onCancel={event => {event.preventDefault(); close();}}>
    <header>
      <h2>{t('预测学术影响力', 'Predict academic impact')}</h2>
      <button className="icon-button" onClick={close} aria-label={t('关闭','Close')}><X size={17}/></button>
    </header>
    <p className="folder-help">
      {invalidTarget ? t('请检查 NAIP 服务地址并刷新列表。','Check the NAIP service address and refresh the list.') : <>
        {t('只将勾选论文的标题和原文摘要发送到 ', 'Only the selected titles and original abstracts will be sent to ')}
        {origin ? <>
          <strong>{origin}</strong> · {t('自托管 NAIP v1。请确认你信任该服务。', 'Self-hosted NAIP v1. Confirm that you trust this service.')}
        </> : <>
          <a href="https://huggingface.co/spaces/ssocean/Newborn_Article_Impact_Predict" target="_blank" rel="noopener noreferrer">Hugging Face · NAIP v1</a>
          {t('。公开服务会记录输入，请勿选择未公开的内容。', '. This public service logs inputs. Exclude private work.')}
        </>}
      </>}
      {' '}{t('分数范围为 0–1，仅辅助安排阅读顺序，不能衡量论文质量或创新性。', 'Scores range from 0 to 1. Use them for reading priority only, not as measures of quality or novelty.')}
      {' '}<a href="/impact-demo/" target="_blank" rel="noopener noreferrer">{t('粘贴标题和摘要试评分 ↗', 'Try the scoring demo ↗')}</a>
    </p>
    <div className="impact-summary" role="status">
      <span>{t('已评分', 'Scored')} {scored} / {rows.length}{skipped > 0 && ` · ${t('跳过', 'Skipped')} ${skipped}`}</span>
      {eligible > 1 && !running && <button className="text-button" onClick={() =>
        setRows(rows.map(row => ({...row, selected: !row.paper.impact && !unavailable(row.paper) && queue.length < eligible})))}>
        {queue.length === eligible ? t('取消全选','Clear all') : t('全选可评分项','Select eligible')}
      </button>}
    </div>
    <div className="impact-rows">
      {rows.map(({paper, selected, error}) => {
        const reason = unavailable(paper);
        return <div className="impact-row" key={paper.id}>
          <input type="checkbox" disabled={running || !!reason || !!paper.impact} aria-label={paper.title}
            checked={selected} onChange={e => patch(paper.id, {selected: e.target.checked})}/>
          <div>
            <details>
              <summary>{paper.title}</summary>
              <p>{paper.abstractIsExcerpt ? t('未提取原文摘要','No original abstract extracted') : paper.abstract || '—'}</p>
            </details>
            {paper.impact ? <ImpactBadge paper={paper}/> : active === paper.id ?
              <small role="status"><Loader2 className="spin" size={13}/>{t('正在预测…','Predicting…')}</small> :
              error ? <small role="alert">{error}</small> : reason && <small>{reason}</small>}
          </div>
        </div>;
      })}
    </div>
    <footer>
      {running ? <button className="soft-button" onClick={stop}>{t('停止预测', 'Stop')}</button> : <>
        <button className="soft-button" onClick={close}>{t('关闭','Close')}</button>
        {scored > 0 && <button className={queue.length ? 'soft-button' : 'primary-button'} onClick={() => {onRank(); close();}}>
          {t('按影响力排序','Rank by impact')}
        </button>}
        {!invalidTarget && queue.length > 0 && <button className="primary-button" onClick={run}>
          {started ? t('继续预测','Resume') : t('发送并预测','Send and predict')} ({queue.length})
        </button>}
      </>}
    </footer>
  </dialog>;
}
