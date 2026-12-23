import {useState} from 'react';
import {t} from './i18n';
import type {Preview} from './IntegrityVerification';
import {apiUrl} from './workspace-mode';

export type EliesReport = {
  status:string, pairs:number|null, checked?:number, checkedPairs?:number, attemptedPairs?:number, totalPairs?:number,
  skipped?:{sparse:number,failed:number,unattempted:number}, matches?:{a:string,b:string}[]
};
type PanelBox = {x:number,y:number,width:number,height:number};
type PanelRegion = {image:string,boxes:PanelBox[]};
type PanelRef = {image:string,index:number};
export type PanelReport = {
  regions:PanelRegion[], checkedPairs:number, totalPairs:number, truncated:boolean, refinementLimited?:boolean,
  matches:{a:PanelRef,b:PanelRef,score:number,transform:string}[]
};

export function EliesEvidence({report:r,scanned}:{report:EliesReport,scanned:number}){
  if(r.status==='off'||r.status==='empty')return null;
  if(r.status==='unconfigured')return <p>ELIES · {t('未配置','Not configured')}</p>;
  // Older servers only reported the number of comparisons in the selected batch.
  const total=r.totalPairs??scanned*(scanned+1)/2;
  const unattempted=r.skipped?.unattempted??Math.max(0,total-(r.attemptedPairs??total));
  const incomplete=r.status!=='ok'||(r.checkedPairs??0)<total;
  const matches=[...(r.matches??[])].sort((a,b)=>Number(a.a===a.b)-Number(b.a===b.b));
  const row=({a,b}:typeof matches[number])=><div key={a+'|'+b} className="ic-alert">{a===b?
    <>{a} · {t('图内局部相似','Within-image similarity')}</>:
    <>{a} ↔ {b} · {t('跨图局部相似','Similarity across images')}</>}</div>;
  return <div className="ic-elies">
    <h4>ELIES · {t('局部相似检查','Local similarity')}
      {r.pairs!==null&&<span>{t('候选','Candidates')} {r.pairs}</span>}</h4>
    {!!total&&<div>{t('覆盖区域','Regions covered')} {r.checked??0}/{scanned} · {t('已完成比对','Comparisons completed')} {r.checkedPairs??0}/{total}</div>}
    {incomplete&&<div className="ic-alert">
      {r.status==='unavailable'?t('本次未取得有效结果','No usable results'):
        r.status==='insufficient'&&!r.skipped?t('特征点不足','Insufficient keypoints'):t('比对未全部完成','Incomplete comparisons')}
      {!!r.skipped?.sparse&&<> · {t('特征点不足','Too few keypoints')} {r.skipped.sparse}</>}
      {!!r.skipped?.failed&&<> · {t('失败','Failed')} {r.skipped.failed}</>}
      {!!unattempted&&<> · {t('未尝试','Not attempted')} {unattempted}</>}
    </div>}
    {!!total&&<small>{t('每个提取区域做一次图内检查，再对不同区域两两比对。跳过和失败的比对不计入完成数。','Includes one check per region and one for each pair of regions. Skipped and failed checks are excluded from the completed count.')}</small>}
    {matches.slice(0,4).map(row)}
    {matches.length>4&&<details><summary>{t('更多局部相似候选','More similarity candidates')} · {matches.length-4}</summary>
      {matches.slice(4).map(row)}</details>}
  </div>;
}

const letter=(index:number)=>String.fromCharCode(65+index);
const panelLabel=(p:PanelRef)=>p.image+' · '+letter(p.index);
const pct=(value:number)=>value*100+'%';

// Overlay boxes in the preview's own coordinate system. The crop view changes
// only the viewport, never the PNG used for opt-in provenance verification.
function PanelImage({region,preview,index,zoom=false}:{
  region:PanelRegion,preview?:Preview,index?:number,zoom?:boolean
}){
  const [aspect,setAspect]=useState<number>();
  const [failed,setFailed]=useState(false);
  const selected=index===undefined?undefined:region.boxes[index];
  const crop=zoom&&aspect?selected:undefined;
  const ratio=aspect&&(crop?aspect*crop.width/crop.height:aspect);
  const label=region.image+(index===undefined?'':' · '+letter(index));
  return <figure>
    <figcaption>{label}</figcaption>
    {!preview||failed?<small>{t('预览不可用，请重新核查 PDF。','Preview unavailable. Check the PDF again.')}</small>:
      <div className="ic-panel-image" style={{maxWidth:ratio?ratio*310:undefined,aspectRatio:ratio}}>
        <img alt={label} src={apiUrl('/integrity/images/'+preview.id)} onError={()=>setFailed(true)}
          onLoad={({currentTarget:img})=>setAspect(img.naturalWidth/img.naturalHeight)}
          style={crop?{position:'absolute',width:pct(1/crop.width),left:pct(-crop.x/crop.width),top:pct(-crop.y/crop.height)}:undefined}/>
        {!crop&&region.boxes.map((box,i)=>(index===undefined||index===i)&&
          <span key={i} aria-hidden="true" className={selected?'ic-panel-box selected':'ic-panel-box'}
            style={{left:pct(box.x),top:pct(box.y),width:pct(box.width),height:pct(box.height)}}>
            <b>{letter(i)}</b>
          </span>)}
      </div>}
  </figure>;
}

export function PanelEvidence({report:r,previews=[],scanned}:{report:PanelReport,previews?:Preview[],scanned:number}){
  const [pairIndex,setPairIndex]=useState(0);
  const [regionIndex,setRegionIndex]=useState(0);
  const [zoom,setZoom]=useState(false);
  const regions=r.regions.filter(row=>row.boxes.length>0);
  const panelCount=regions.reduce((count,row)=>count+row.boxes.length,0);
  const match=r.matches[pairIndex]??r.matches[0];
  const selectedRegion=regions[regionIndex]??regions[0];
  const transform:Record<string,string>={'mirror-x':t('水平翻转','Horizontal flip'),
    'mirror-y':t('垂直翻转','Vertical flip'),'rotate-180':t('旋转 180°','180° rotation')};
  function image(region:PanelRegion,index?:number){
    const preview=previews.find(p=>p.label===region.image);
    return <PanelImage key={preview?.id??region.image} region={region} preview={preview} index={index} zoom={index!==undefined&&zoom}/>;
  }
  return <div className="ic-panels">
    <h4>{t('子图比对','Panel comparison')} {!!r.checkedPairs&&<span>{t('候选','Candidates')} {r.matches.length}</span>}</h4>
    {r.truncated&&<div className="ic-alert">{t('子图检查或候选列表已截断。每个区域最多保留 16 个子图，整篇最多显示 40 组候选。','Panel coverage or candidate list truncated. Up to 16 panels per region and 40 candidate pairs per paper are shown.')}</div>}
    {r.refinementLimited&&<small>{t('近似组合较多，部分组合仅检查原位置和翻转，未微调对齐。','Many similar pairs. Some were compared without extra alignment shifts.')}</small>}
    {regions.length?<>
      <div>{t('已拆分区域','Regions split')} {regions.length}/{scanned} · {panelCount}{t(' 个子图',' panels')}
        {!!r.totalPairs&&<> · {t('已比对','Compared')} {r.checkedPairs}/{r.totalPairs}</>}</div>
      {!r.totalPairs&&<small>{t('没有可比对的子图。','No comparable panels.')}</small>}
      {r.checkedPairs<r.totalPairs&&<small>{t('纹理不足或宽高比差异过大的组合不计入已比对数。','Pairs with too little texture or incompatible aspect ratios are excluded from completed comparisons.')}</small>}
      <small>{t('字母按检测位置自动编号，可能与论文标注不同。请核对分割边界与原图。','Letters follow detected positions and may differ from the paper. Check the boundaries against the original.')}</small>
      {match&&<div className="ic-record">
        <select aria-label={t('子图相似候选','Panel similarity candidates')} value={r.matches.indexOf(match)} onChange={e=>setPairIndex(Number(e.target.value))}>
          {r.matches.map((pair,i)=><option key={i} value={i}>{i+1}/{r.matches.length}　{panelLabel(pair.a)} ↔ {panelLabel(pair.b)}</option>)}
        </select>
        <div className="ic-actions">
          <strong>{t('相似度','Similarity')} {match.score.toFixed(3)}{transform[match.transform]&&' · '+transform[match.transform]}</strong>
          <button type="button" className="ic-link" onClick={()=>setZoom(value=>!value)}>
            {zoom?t('查看原图位置','Show in region'):t('放大对比','Compare close-ups')}</button>
        </div>
        <div className="ic-panel-pair">{[match.a,match.b].map((ref,i)=>{
          const region=regions.find(row=>row.image===ref.image);
          return <div key={i}>{region&&image(region,ref.index)}</div>;
        })}</div>
        <small>{t('相似度仅供筛查，需排除相同图例、标尺和实验对照。','Review shared legends, scale bars and controls before interpreting similarity.')}</small>
      </div>}
      <details><summary>{t('查看自动拆分边界','Inspect detected panel boundaries')}</summary>
        <select aria-label={t('查看拆分区域','Inspect split region')} value={regions.indexOf(selectedRegion)} onChange={e=>setRegionIndex(Number(e.target.value))}>
          {regions.map((region,i)=><option key={region.image} value={i}>{region.image} · {region.boxes.length}{t(' 个子图',' panels')}</option>)}
        </select>
        {image(selectedRegion)}
      </details>
    </>:<small>{t('未识别出可拆分的子图，无法比对子图。','No panel boundaries detected. Panel comparison unavailable.')}</small>}
  </div>;
}
