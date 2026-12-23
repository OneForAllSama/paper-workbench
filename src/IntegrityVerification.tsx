import {useEffect,useRef,useState} from 'react';
import {Check,Copy,Download,ExternalLink} from 'lucide-react';
import {api} from './types';
import {apiUrl} from './workspace-mode';
import {ApiRequestError} from './selection-errors';
import {t} from './i18n';
import type {Audit} from './IntegrityEvidence';

type Provider='openai'|'google';
type Signal={type:'synthid'|'c2pa',outcome:string,validation?:string,model?:string,issuer?:string,creationTypes?:string[]};
export type Verification={provider:Provider,status:string,checkedAt:string,signals?:Signal[],likelihood?:string};
export type Preview={id:string,label:string,results?:Partial<Record<Provider,Verification>>};
const providers={openai:'OpenAI',google:'Google Verify AI'};
const site={openai:'https://openai.com/verify/',google:'https://synthid.com/'};
function VerificationDetail({result:r}:{result:Verification}){
  const messages:Record<string,string>={
    denied:t('授权失败，请检查密钥或项目准入。','Check API credentials and project access.'),
    quota:t('已达配额或请求上限，请稍后再试。','Rate or quota limit reached.'),
    expired:t('图片已过期，请重新核查全文。','Image expired. Run the full check again.'),
    unconfigured:t('服务未配置。','Service not configured.'),
  };
  const levels:Record<string,string>={VERY_LOW:t('很低','Very low'),LOW:t('低','Low'),MEDIUM:t('中等','Medium'),HIGH:t('高','High'),VERY_HIGH:t('很高','Very high')};
  const outcome:Record<string,string>={detected:t('检出','Detected'),not_detected:t('未检出','Not detected'),VALID_MANIFEST:t('有效凭证','Valid manifest'),INVALID_MANIFEST:t('凭证无效','Invalid manifest'),NOT_DETECTED:t('未检出','Not detected'),UNSUPPORTED_FORMAT:t('不支持该格式','Unsupported')};
  return <div className="ic-record" role="status"><strong>{providers[r.provider]}</strong>
    {r.status!=='ok'?<p>{messages[r.status]||t('核验未完成，未得到官方结果。','Verification incomplete. No official result.')}</p>:<>
      {r.likelihood&&<p>{t('AI 生成可能性','AI generation likelihood')} · {levels[r.likelihood]||r.likelihood}</p>}
      {r.signals?.map((s,i)=><div key={i}>{s.type==='c2pa'?'C2PA':'SynthID'} · {outcome[s.outcome]||s.outcome}
        {s.validation&&' · '+s.validation}{s.issuer&&' · '+s.issuer}{s.model&&' · '+s.model}
        {s.creationTypes?.length?<small>{s.creationTypes.join(' / ')}</small>:null}</div>)}
    </>}
    <small>{new Date(r.checkedAt).toLocaleString()}</small>
  </div>;
}
export function IntegrityVerification({audit,caps,save,disabled}:{audit:Audit,caps?:{openai?:boolean,google?:boolean},save:(a:Audit)=>void,disabled:boolean}){
  const images=audit.figures?.previews||[];
  const [index,setIndex]=useState(0);
  const [provider,setProvider]=useState<Provider>(caps?.google?'google':'openai');
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(new Set<string>());
  const [zoom,setZoom]=useState(false);
  const [copied,setCopied]=useState('');
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  const image=images[index];
  if(!image)return null;
  const url=(id:string)=>apiUrl('/integrity/images/'+id);
  const name=providers[provider],enabled=caps?.[provider],expired=failed.has(image.id);
  const verify=async()=>{
    if(!enabled||expired||busy||disabled)return;
    const task=new AbortController();
    controller.current=task;
    setBusy(true);
    let result:Verification;
    try{
      result=await api<Verification>('/integrity/verify',{method:'POST',body:JSON.stringify({provider,id:image.id,consent:true}),signal:task.signal});
    }catch(e){
      result={provider,status:e instanceof ApiRequestError&&e.status===410?'expired':'unavailable',checkedAt:new Date().toISOString()};
    }
    if(task.signal.aborted)return;
    setBusy(false);
    const previews=images.map(entry=>entry.id===image.id?{...entry,results:{...entry.results,[provider]:result}}:entry);
    save({...audit,figures:{...audit.figures!,previews}});
  };
  async function copy(){
    try{
      if(!navigator.clipboard?.write||typeof ClipboardItem==='undefined')throw Error();
      const blob=fetch(url(image.id),{redirect:'error'}).then(r=>{if(!r.ok)throw Error();return r.blob();});
      await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
      setCopied(image.id);
    }catch{setCopied('failed');}
  }
  return <section className="ic-verify">
    <h3>{t('官方图片核验','Official image verification')} <b>{index+1} / {images.length}</b></h3>
    <small>{t('选中一张图后再发送。只传该区域的 PNG，不传论文和其他图片。','Select a figure before sending. Only the selected PNG crop is shared.')}</small>
    <div className="ic-thumbs">
      {images.map((entry,i)=><button type="button" key={entry.id} aria-label={entry.label} aria-pressed={i===index} disabled={busy}
        onClick={()=>{setIndex(i);setCopied('');setZoom(false);}}>
        {failed.has(entry.id)?'—':<img src={url(entry.id)} alt="" onError={()=>setFailed(last=>new Set(last).add(entry.id))}/>}
        <span>{i+1}{Object.values(entry.results||{}).some(r=>r?.status==='ok')?' ✓':''}</span>
      </button>)}
    </div>
    {expired?<p role="alert">{t('图片已失效，请重新核查全文与图片。','Image expired. Check the PDF again.')}</p>:<>
      <button type="button" className="ic-zoom" aria-label={zoom?t('缩小图片','Reduce preview'):t('放大图片','Enlarge preview')} aria-pressed={zoom} onClick={()=>setZoom(v=>!v)}>
        <img className="ic-original" src={url(image.id)} alt={image.label}/>
      </button>
      <div className="ic-actions"><strong>{image.label}</strong>
        <a download={'figure-'+(index+1)+'.png'} href={url(image.id)}><Download size={13}/> {t('保存图片','Save image')}</a>
        <button type="button" className="ic-link" onClick={()=>void copy()}>{copied===image.id?<Check size={14}/>:<Copy size={14}/>}
          {copied===image.id?t('已复制','Copied'):t('复制图片','Copy image')}</button>
      </div>
      {copied==='failed'&&<small>{t('浏览器不支持复制，请使用保存图片。','Copy unavailable. Save the image instead.')}</small>}
    </>}
    <div className="ic-switch">{(['openai','google'] as const).map(p=><button type="button" disabled={busy} key={p} aria-pressed={provider===p} onClick={()=>setProvider(p)}>{providers[p]}</button>)}</div>
    <small>{provider==='openai'?t('核对 OpenAI 的 C2PA 来源凭证和 SynthID 水印。','Checks for OpenAI C2PA and SynthID signals.'):
      t('Google Cloud 返回 AI 生成可能性等级及 C2PA 信息，使用全球端点。','Google Cloud returns likelihood and C2PA data via its global endpoint.')}</small>
    {enabled?<button type="button" className="ic-primary" disabled={busy||disabled||expired} onClick={()=>void verify()}>
      {busy?t('正在核验…','Verifying…'):t('发送此图至 ','Send this image to ')+name+t(' 核验','')}</button>:
      <small>{t('未连接官方 API。可保存此图，前往官网手动上传核验。','API not connected. Save this image and upload it to the official site.')}</small>}
    <div className="ic-actions"><a href={site[provider]} target="_blank" rel="noreferrer">{provider==='openai'?'OpenAI Verify':'Google SynthID Detector'} <ExternalLink size={13}/></a>
    </div>
    <details>
      <summary>{t('申请与连接 API','API access and setup')}</summary>
      {provider==='openai'?<>
        <small>{t('图片核验在默认限额内可直接使用 OpenAI 项目密钥。将密钥保存在工作台服务器的 PAPER_WORKBENCH_OPENAI_VERIFY_KEY 中，然后重启工作台。','For standard image limits, set PAPER_WORKBENCH_OPENAI_VERIFY_KEY to your OpenAI project key on the server and restart the workbench.')}</small>
        <div className="ic-actions">
          <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">{t('创建项目密钥','Create project key')} <ExternalLink size={13}/></a>
          <a href="https://openai.com/form/content-provenance-api/" target="_blank" rel="noreferrer">{t('申请图片提额','Request higher image limits')} <ExternalLink size={13}/></a>
        </div>
      </>:<>
        <small>{t('Google 需先批准 Cloud 项目。请准备机构邮箱、项目 ID 和项目编号。获批后在服务器设置 GOOGLE_CLOUD_PROJECT 和短期令牌 GOOGLE_OAUTH_ACCESS_TOKEN，更新令牌后重启工作台。','Google must approve your Cloud project. Apply with your institutional email, project ID and project number. Set GOOGLE_CLOUD_PROJECT and the short-lived GOOGLE_OAUTH_ACCESS_TOKEN on the server. Restart after updating the token.')}</small>
        <div className="ic-actions">
          <a href="https://docs.google.com/forms/d/e/1FAIpQLSebgjLrAqNQaPU9Pqx2w1ibv5xmU7yxnD4RXNUW7H-JegTEnw/viewform" target="_blank" rel="noreferrer">{t('申请 Verify AI','Apply for Verify AI')} <ExternalLink size={13}/></a>
          <a href="https://docs.cloud.google.com/gemini/platform/models/safety/verify-ai" target="_blank" rel="noreferrer">{t('Google 接入文档','Google API guide')} <ExternalLink size={13}/></a>
        </div>
      </>}
    </details>
    {Object.values(image.results||{}).map(r=>r&&<VerificationDetail key={r.provider} result={r}/>)}
    <small>{t('PDF 内的图已裁切并重新编码，原图元数据通常会丢失，水印也可能受损。未检出不能证明由人创作。统计图和示意图应结合原始数据核对。','Cropped PDF regions are re-encoded. Metadata may be lost and watermarks degraded. No signal does not prove human creation. Check plots against underlying data.')}</small>
  </section>;
}
