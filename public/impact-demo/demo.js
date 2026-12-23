import { examples } from './examples.js';

const el = id => document.getElementById(id);
const api = '/api/impact-demo';
const metrics = {
  quality:'论文质量预测', naip:'学术影响力预测', llm:'阅读优先级', local:'信息覆盖度',
};
const notes = {
  quality:'根据标题和摘要估计论文质量，分数不能替代同行评审，也不能解释为引用概率。',
  naip:'预测学术影响力。v1 与 v2.1 是两个不同模型，分数不混排。',
  local:'方法、评测、对照、量化结果、局限或消融各占 20%。仅匹配关键词，不预测影响力。',
  llm:'工作台模型评估阅读优先级。新意和证据各占 40%，潜在适用范围占 20%。',
};
let providers = [], current, editing, job;
let papers = [];
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const isScored = p => Number.isFinite(p.result?.score);
const pending = () => papers.filter(p => !isScored(p));
const payload = ({title,abstract}) => ({
  provider:current.id, title, abstract, revision:current.revision, consent:true,
});
function resetEditor(p) {
  editing=p;
  el('title').value=p?.title ?? '';
  el('abstract').value=p?.abstract ?? '';
  el('editor').textContent=p?'编辑论文':'添加论文';
  el('cancel').hidden=!p;
  el('add').textContent=p?'保存修改':'加入列表';
  el('warning').textContent='';
  count();
}
function count() {
  const n=el('title').value.length+el('abstract').value.length;
  el('count').textContent=n.toLocaleString('en-US')+' / 8,000';
  el('count').classList.toggle('warn',n>8000);
}
function loadExamples() {
  for (const example of examples) {
    const {title,abstract}=example;
    if (!papers.some(p=>p.title===title && p.abstract===abstract)) {
      const result=current?.id==='quality'?{...example,recorded:true}:null;
      papers.push({title,abstract,result});
    }
  }
  render();
}
function selectProvider() {
  current=providers.find(p=>p.id===el('provider').value);
  const {id,available,origin,model}=current;
  const notice=el('notice');
  notice.classList.toggle('attention',!available || id==='naip');
  if (!available) {
    notice.textContent=id==='llm'?'尚未配置模型。请在文库的「模型设置」中添加 API，再刷新本页。':'请检查自托管 NAIP 接口地址。';
  } else if (id==='local') {
    notice.textContent='只在本机检查标题和摘要中的信息线索，无需密钥。分数反映关键词覆盖度。';
  } else if(id==='llm') {
    notice.textContent='点击发送后，标题和摘要将交给 '+origin+' 上的 '+model+'，可能产生 API 费用。';
  } else {
    const publicSpace=origin.endsWith('.hf.space');
    notice.textContent=(id==='naip' && publicSpace?'v1 近期推理失败，可手动重试。':'')+
      '点击发送后，仅提交英文标题和摘要至 '+origin+'。'+
      (publicSpace?'公开服务会记录输入，请勿提交未公开稿件。':'请确认你信任此服务。');
  }
  el('metric').textContent=metrics[id];
  el('legend').textContent=notes[id]+' 分数范围 0–1，未评分的排在最后。';
  el('curl').textContent='curl -sS '+location.origin+api+' -H "Content-Type: application/json" -d '+ "'" +JSON.stringify(payload(examples[0]))+"'";
  for (const p of papers) {
    const fixture=id==='quality' && examples.find(x=>x.title===p.title && x.abstract===p.abstract);
    p.result=fixture?{...fixture,recorded:true}:null;
    p.error='';
  }
  render();
}
function makeRow(p,index) {
  const row=node('li','paper');
  const ranked=isScored(p);
  const info=node('div','info');
  const line=node('div','line');
  const title=node('button','title',p.title);
  const desc=node('p','description',p.abstract);
  desc.hidden=true;
  title.setAttribute('aria-expanded','false');
  title.title='展开或收起摘要';
  title.onclick=()=>{
    desc.hidden=!desc.hidden;
    title.setAttribute('aria-expanded', String(!desc.hidden));
  };
  line.append(title,node('span','output',ranked?p.result.score.toFixed(4):'—'));
  info.append(line,desc);
  if (ranked) {
    const bar=node('progress','bar');
    bar.max=1;
    bar.value=p.result.score;
    bar.setAttribute('aria-label',metrics[current.id]);
    info.append(bar);
  }
  const text=p.busy?'评分中…':p.error || (p.result?.recorded?'':p.result?.reason);
  if (text) info.append(node('p','reason'+(p.error?' error':''),text));
  let source=ranked?(p.result.recorded?'虚构样例 · API 实测':current.name+' · 本次评分'):'待评分';
  if (Number.isFinite(p.result?.rawScore)) source+=' · 原始分 '+p.result.rawScore.toFixed(4);
  const meta=node('div','meta');
  const edit=node('button','link','编辑');
  const remove=node('button','link remove','移除');
  edit.disabled=remove.disabled=!!job;
  edit.onclick=()=>{resetEditor(p);el('title').focus();render();};
  remove.onclick=()=>{
    papers=papers.filter(x=>x!==p);
    if(editing===p)resetEditor();
    render();
  };
  meta.append(node('span','source',source),edit,remove);
  info.append(meta);
  row.append(node('span','index',ranked?String(index+1).padStart(2,'0'):'·'),info);
  return row;
}
function render() {
  if(!current)return;
  const n=pending().length, total=papers.length;
  const ranked=[...papers].sort((a,b)=>(b.result?.score??-1)-(a.result?.score??-1)||
    (b.result?.rawScore??0)-(a.result?.rawScore??0));
  el('rows').replaceChildren(...ranked.map(makeRow));
  el('total').textContent=total;
  el('status').textContent='已评分 '+(total-n)+' / '+total+(job?' · 请求中':papers.some(p=>p.error)?' · 部分失败':'');
  el('empty').hidden=!!total;
  el('provider').disabled=!!job;
  el('clear').disabled=!!job||!total;
  for(const id of ['sample','add','title','abstract','cancel'])el(id).disabled=!!job;
  el('score').disabled=!current.available||!total||!!editing;
  el('stop').hidden=!job;
  el('score').hidden=!!job;
  el('score').textContent=current.id==='local'?'本地评分':(n?'发送并评分 ':'重新发送 ')+(n||total)+' 篇';
}
async function run() {
  const queue=pending().length?pending():[...papers];
  if(!queue.length||job||!current.available||editing)return;
  if(current.id!=='local' && !confirm('将以下 '+queue.length+' 篇论文的标题和摘要发送到 '+current.origin+'（'+current.name+'）进行评分。\n\n'+queue.map(p=>p.title.slice(0,90)).join('\n')+'\n\n请确认允许提交这些内容。'))return;
  job=new AbortController();
  try {
    for (const p of queue) {
      if(job.signal.aborted)break;
      p.busy=true;
      p.error='';
      p.result=null;
      render();
      try {
        const r=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload(p)),signal:job.signal});
        const data=await r.json();
        if(!r.ok){
          p.error=data.error||'评分失败，请稍后重试。';
          if([409,429,503].includes(r.status))break;
        } else if(Number.isFinite(data.score)&&data.score>=0&&data.score<=1) {
          p.result=data;
        } else p.error='接口未返回有效分数。';
      } catch {
        p.error=job.signal.aborted?'已停止等待。已发送的请求可能仍在处理。':'无法连接到本机 API，请检查服务。';
        break;
      } finally { p.busy=false; }
    }
  } finally {job=null;render();}
}
el('entry').onsubmit=event=>{
  event.preventDefault();
  const title=el('title').value.trim(),abstract=el('abstract').value.trim();
  const warn=el('warning');
  if(!title||!abstract||title.length+abstract.length>8000){warn.textContent='请填写标题和摘要，合计不超过 8,000 个字符。';return;}
  if(papers.some(p=>p!==editing&&p.title===title&&p.abstract===abstract)){warn.textContent='这篇论文已在列表中。';return;}
  if(editing){
    if(title!==editing.title||abstract!==editing.abstract)Object.assign(editing,{title,abstract,result:null,error:''});
  } else papers.push({title,abstract});
  resetEditor();
  render();
};
el('entry').oninput=count;
el('cancel').onclick=()=>{resetEditor();render();};
el('clear').onclick=()=>{
  if(papers.some(p=>!examples.some(x=>x.title===p.title&&x.abstract===p.abstract))&&!confirm('清空列表中所有论文和分数？'))return;
  papers=[];
  resetEditor();
  render();
};
el('sample').onclick=loadExamples;
el('score').onclick=run;
el('stop').onclick=()=>job?.abort();
el('provider').onchange=selectProvider;
try {
  const r=await fetch(api);
  if(!r.ok)throw Error();
  providers=(await r.json()).providers;
  el('provider').replaceChildren(...providers.map(p=>new Option(p.name+' · '+metrics[p.id]+(!p.available?'（未配置）':''),p.id)));
  el('provider').value=providers.some(p=>p.id==='quality')?'quality':'local';
  loadExamples();
  selectProvider();
} catch {
  el('notice').textContent='本机评分 API 不可用，请启动最新版 Paper Workbench 后刷新。';
  el('notice').classList.add('attention');
  el('provider').replaceChildren(new Option('无法连接服务'));
  el('sample').disabled=el('clear').disabled=true;
}
