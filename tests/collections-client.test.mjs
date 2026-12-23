import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import ts from 'typescript';
const require=createRequire(import.meta.url),cache=new Map();
function load(filename){
 filename=path.resolve(filename);if(cache.has(filename))return cache.get(filename).exports;
 const module={exports:{}};cache.set(filename,module);
 const source=fs.readFileSync(filename,'utf8');const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText;
 const localRequire=id=>{if(id.endsWith('.css'))return{};if(!id.startsWith('.'))return require(id);const base=path.resolve(path.dirname(filename),id),file=[base,base+'.ts',base+'.tsx'].find(f=>fs.existsSync(f));return load(file);};
 new Function('require','module','exports',js)(localRequire,module,module.exports);return module.exports;
}
const {collectionPapers,collectionTotal,collectionPath,filterCollectionPapers,collectionName}=load('src/collections.ts');
const folders=[{id:'root',name:'Course',kind:'custom',parentId:null,paperIds:['a']},{id:'child',name:'Topic',kind:'custom',parentId:'root',paperIds:['a','b']},{id:'reading',name:'reading',status:'reading',kind:'status',parentId:null,paperIds:['c']}];
const papers=[{id:'a',title:'Residual learning',authors:['Researcher A'],tags:['Vision'],createdAt:'2026-01-01'},{id:'b',title:'Attention',authors:['Researcher B'],tags:['Language'],createdAt:'2026-01-03'},{id:'c',title:'Contrastive learning',authors:[],tags:['Vision'],createdAt:'2026-01-02'}];
test('folder paths, recursive counts and direct membership have distinct semantics; reading status does not file a paper',()=>{
 assert.deepEqual(collectionPath(folders,'child').map(f=>f.id),['root','child']);assert.equal(collectionTotal(folders,'root'),2);
 assert.deepEqual(collectionPapers(papers,folders,'root').map(p=>p.id),['a']);assert.deepEqual(collectionPapers(papers,folders,'unfiled').map(p=>p.id),['c']);assert.equal(collectionPapers(papers,folders,'all'),papers);
 assert.deepEqual(collectionPapers(papers,folders,'removed'),[]);
});
test('labels and search narrow a folder without mutating papers or memberships; sort is stable',()=>{
 const before=JSON.stringify({folders,papers});const scope=collectionPapers(papers,folders,'child');
 assert.deepEqual(filterCollectionPapers(scope,'researcher a','Vision','recent').map(p=>p.id),['a']);assert.deepEqual(filterCollectionPapers(scope,'','Vision','title').map(p=>p.id),['a']);
 assert.deepEqual(filterCollectionPapers(scope,'','','recent').map(p=>p.id),['b','a']);assert.deepEqual(filterCollectionPapers(scope,'','','title').map(p=>p.id),['b','a']);assert.equal(JSON.stringify({folders,papers}),before);
});
test('library and paper folder controls render in both languages without translating user folder names',()=>{
 const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');const {default:Library,PaperFolderButton}=load('src/LibraryWorkspace.tsx');
 const previous=global.window;
 try{for(const locale of ['zh','en']){global.window={location:{pathname:'/'+locale,hostname:'localhost'},localStorage:{getItem:()=>null}};
  const markup=renderToStaticMarkup(React.createElement(Library,{papers,onOpen(){},onFavorite(){},onImport(){}}));
  assert.match(markup,locale==='zh'?/文库文件夹/:/Library folders/);assert.match(markup,locale==='zh'?/未归档/:/Unfiled/);assert.match(markup,locale==='zh'?/新建文件夹/:/New folder/);
  const control=renderToStaticMarkup(React.createElement(PaperFolderButton,{paperId:'a'}));assert.match(control,locale==='zh'?/整理到文件夹/:/Organize into folders/);
  assert.equal(collectionName(folders[0]),'Course');assert.equal(collectionName(folders[2]),locale==='zh'?'在读':'Reading');
 }}finally{if(previous===undefined)delete global.window;else global.window=previous;}
});
test('sample library keeps folder navigation but exposes no editable memberships',()=>{
 const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');const {default:Library,PaperFolderButton}=load('src/LibraryWorkspace.tsx');
 const previous=global.window;
 try{
  global.window={location:{pathname:'/en/',hostname:'localhost',href:'http://localhost/en/?demo=1'},localStorage:{getItem:()=>null}};
  const markup=renderToStaticMarkup(React.createElement(Library,{papers,onOpen(){},onFavorite(){},onImport(){}}));
  assert.match(markup,/All papers/);assert.match(markup,/Library folders/);
  assert.doesNotMatch(markup,/collection-paper-actions|Remove bookmark|Add to folder|Import papers/);
  assert.equal(renderToStaticMarkup(React.createElement(PaperFolderButton,{paperId:'a'})),'');
  assert.match(markup,/class="collection-new" disabled=""/);
 }finally{if(previous===undefined)delete global.window;else global.window=previous;}
});

test('arXiv-only results use the library score and persistent ID only for matching metadata', () => {
  const {matchLibraryResults} = load('src/collections.ts');
  const result = {id:'arxiv:1', source:'arxiv', url:'https://arxiv.org/abs/1', impactRevision:'a'};
  const stored = {...result, id:'local', impact:{score:0.72,rawScore:0.71}, favorite:true};
  assert.deepEqual(matchLibraryResults([result], [stored]), [stored]);
  for (const changed of [{impactRevision:'b'}, {url:'other'}, {impactUnavailable:'excerpt'}]) {
    assert.deepEqual(matchLibraryResults([result], [{...stored,...changed}]), [result]);
  }
});

test('impact ranking respects filters, breaks saturated ties by raw score and never ranks missing above zero', () => {
  const entries = [
    ['unknown'], ['low', 0, -20], ['tie', 1, 4], ['high', 1, 5], ['tie2', 1, 4], ['missing'],
  ].map(([id, score, rawScore]) => ({
    id, title: 'Attention for ' + id, tags: ['Vision'], impact: score === undefined ? undefined : {score, rawScore},
  }));
  const before = structuredClone(entries);
  const sorted = filterCollectionPapers([...entries, ...papers], 'attention', 'Vision', 'impact');
  assert.deepEqual(sorted.map(p => p.id), ['high','tie','tie2','low','unknown','missing']);
  assert.deepEqual(entries, before);
});

for (const lang of ['zh','en']) test('impact dialog reviews selected data, pauses on quota and resumes without resending (' + lang + ')', async t => {
  const {JSDOM} = require('jsdom');
  const React = require('react'), {act} = React, {createRoot} = require('react-dom/client');
  const {ImpactAction} = load('src/PaperImpact.tsx');
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost/' + lang + '/'});
  const win = dom.window;
  win.HTMLDialogElement.prototype.showModal = function(){ this.open = true; };
  win.HTMLDialogElement.prototype.close = function(){ this.open = false; };
  const doc = win.document;
  const calls = [], received = [];
  const fetch = async (url, init) => {
    calls.push({url, data:JSON.parse(init.body)});
    if (calls.length === 2) return Response.json({error:'private details'}, {status:429});
    return Response.json({impact:{score:0.647,rawScore:0.39,model:'ssocean/NAIP'}});
  };
  for (const [key,value] of Object.entries({window:win,document:doc,IS_REACT_ACT_ENVIRONMENT:true,fetch})) {
    const old = globalThis[key];
    globalThis[key] = value;
    t.after(() => {if (old === undefined) delete globalThis[key]; else globalThis[key] = old;});
  }
  const root = createRoot(doc.querySelector('#root'));
  const rows = ['arxiv:hep-th/1','retry','skip','deselected','cached'].map(id => ({
    id, title:id + ' <script>example</script>', abstract:'Private text', impactRevision:id,
    impactUnavailable:id === 'skip' ? 'excerpt' : undefined,
    impact:id === 'cached' ? {score:1,rawScore:5} : undefined,
  }));
  const click = selector => act(async () => doc.querySelector(selector).click());
  let ranked = 0;
  const render = papers => act(async () => root.render(React.createElement(React.StrictMode, null,
    React.createElement(ImpactAction, {papers, onScored: (p,result) => received.push([p.id,result.score]), onRank: () => ranked++}))));
  try {
    await render(rows);
    await click('.impact-action');
    assert.match(doc.querySelector('dialog').textContent, lang === 'zh' ? /公开服务会记录输入/ : /public service logs inputs/);
    assert.equal(doc.querySelector('script'), null);
    assert.equal(doc.querySelectorAll('input:disabled').length, 2);
    await click('input[aria-label^="deselected"]');
    await render([{id:'new', title:'Unreviewed new paper', impactRevision:'new'}]);
    assert.equal(calls.length, 0);
    await click('footer .primary-button');
    assert.deepEqual(calls.map(c=>c.url), ['/api/papers/arxiv%3Ahep-th%2F1/impact','/api/papers/retry/impact']);
    assert.deepEqual(calls[0].data, {consent:true,revision:rows[0].impactRevision});
    assert.match(doc.querySelector('[role=alert]').textContent,/ZeroGPU/);
    assert.doesNotMatch(doc.body.textContent,/private details/);
    await click('footer .primary-button');
    assert.deepEqual(received, [[rows[0].id,0.647],['retry',0.647]]);
    assert.equal(calls.length,3);
    assert.match(doc.body.textContent,/0\.6470/);
    await click('footer .primary-button');
    assert.equal(ranked,1);
    assert.equal(doc.querySelector('dialog'),null);
    await click('.impact-action');
    globalThis.fetch = (_,init) => new Promise((_,reject) => init.signal.addEventListener('abort',()=>reject(new Error('aborted'))));
    await click('footer .primary-button');
    await click('footer .soft-button');
    assert.equal(doc.querySelector('[role=alert]'),null);
    assert.equal(received.length,2);
    assert.ok(doc.querySelector('footer .primary-button'));
  } finally {await act(async () => root.unmount());win.close();}
});

test('Discover scores public results, ranks incrementally, filters, retries and cancels stale searches', async t => {
  const {JSDOM} = require('jsdom');
  const React = require('react'), {act} = React, {createRoot} = require('react-dom/client');
  const {useSearchScoring} = load('src/SearchScoring.tsx');
  const dom = new JSDOM('<div id="root"></div>', {url:'http://localhost/zh/'});
  const win = dom.window, doc = win.document;
  const scoring = {versions:['v2.1','v1'],origin:'https://example.hf.space'};
  const rows = ['first','high','quota','tie','skip','private'].map((id,i) => ({
    id, title:'Study of '+id, abstract:i===1?'We propose a method and compare two datasets.':'Private text',
    impactRevision:'revision-'+id, impactUnavailable:id==='skip'?'language':undefined,
    searchScoreId:i<5?'arxiv:'+id:undefined,
  }));
  const calls = [];
  const fetch = async (url,init) => {
    if (url==='/api/search?q=') return Response.json({scoring});
    assert.equal(url,'/api/search/score');
    const body=JSON.parse(init.body);
    calls.push(body);
    if(calls.length===3)return Response.json({error:'quota'},{status:429});
    const score=body.version==='v1'?0.41:({'arxiv:first':0,'arxiv:high':0.84,'arxiv:quota':0.5,'arxiv:tie':0.84})[body.id];
    return Response.json({score,rawScore:score,version:body.version});
  };
  for (const [key,value] of Object.entries({window:win,document:doc,localStorage:win.localStorage,IS_REACT_ACT_ENVIRONMENT:true,fetch})) {
    const old = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  const root=createRoot(doc.querySelector('#root'));
  let ctl;
  function Surface(){
    ctl=useSearchScoring(true);
    return React.createElement('div',null,ctl.options,ctl.controls);
  }
  const ids=()=>ctl.list(rows).map(p=>p.id);
  const change=(label,value)=>act(async()=>{
    const select=doc.querySelector('select[aria-label="'+label+'"]');
    select.value=value;
    select.dispatchEvent(new win.Event('change',{bubbles:true}));
  });
  const click=selector=>act(async()=>doc.querySelector(selector).click());
  const accept=(papers=rows)=>act(async()=>ctl.accept(papers,scoring));
  try{
    await act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(Surface))));
    await accept();
    assert.equal(doc.querySelector('.score-toggle input').checked,false);
    assert.deepEqual(calls,[]);
    await click('.score-toggle input');
    assert.equal(win.localStorage.getItem('pw-auto-score-arxiv'),'on');
    assert.deepEqual(calls,rows.slice(0,3).map(p=>({id:p.searchScoreId,revision:p.impactRevision,version:'v2.1'})));
    assert.ok(doc.querySelector('.score-warning'));
    assert.deepEqual(ids(),['high','first','quota','tie','skip','private']);
    await change('最低分','0');
    assert.deepEqual(ids(),['high','first']);
    await change('最低分','0.6');
    assert.deepEqual(ids(),['high']);
    await change('最低分','0.9');
    assert.deepEqual(ids(),[]);
    await act(async()=>ctl.clearFilter());
    await click('.score-progress > button');
    assert.deepEqual(calls.slice(3).map(b=>b.id),['arxiv:quota','arxiv:tie']);
    assert.deepEqual(ids(),['high','tie','quota','first','skip','private']);
    await change('显示数量','3');
    assert.deepEqual(ids(),['high','tie','quota']);
    assert.doesNotMatch(doc.body.textContent,/评分本地结果/);
    await change('排序','default');
    assert.deepEqual(ids(),['first','high','quota']);
    await change('排序','score');
    await change('评分模型','signals');
    assert.equal(calls.length,5);
    assert.equal(ids()[0],'high');
    await change('评分模型','v1');
    assert.deepEqual(calls.slice(5).map(b=>b.version),Array(4).fill('v1'));
    await change('评分模型','v2.1');
    assert.deepEqual(ids(),['high','tie','quota']);
    assert.equal(calls.length,9);
    await click('.score-toggle input');
    const fresh={...rows[0],id:'fresh',impactRevision:'new',searchScoreId:'arxiv:fresh'};
    const previous={...fresh,searchScores:{'v2.1':{score:0.63,rawScore:0.09}}};
    await accept([previous]);
    assert.match(doc.querySelector('[role=status]').textContent,/1\/1/);
    assert.equal(calls.length,9);
    await accept([fresh]);
    assert.equal(calls.length,9);
    assert.equal(win.localStorage.getItem('pw-auto-score-arxiv'),'off');
    let signal,finish;
    globalThis.fetch=(_,init)=>new Promise(resolve=>{signal=init.signal;finish=resolve;});
    await click('.score-toggle input');
    assert.equal(signal.aborted,false);
    await accept([rows[5]]);
    assert.equal(signal.aborted,true);
    await act(async()=>finish(Response.json({score:1,rawScore:1,version:'v2.1'})));
    assert.match(doc.querySelector('[role=status]').textContent,/0\/1/);
    assert.doesNotMatch(doc.body.textContent,/重试未评分项/);
    let review;
    win.confirm=message=>{review=message;return false;};
    await click('.score-progress > button');
    assert.match(review,/Study of private/);
    assert.doesNotMatch(review,/Study of first/);
  }finally{
    await act(async()=>root.unmount());
    win.close();
  }
});

test('Discover keeps live and cached citations separate from predictions and ignores stale refreshes', async t => {
  const {JSDOM}=require('jsdom');
  const React=require('react'), {act}=React, {createRoot}=require('react-dom/client');
  const {useSearchScoring}=load('src/SearchScoring.tsx');
  const win=new JSDOM('<div id="root"></div>',{url:'http://localhost/zh/'}).window;
  const doc=win.document;
  const rows=['unknown','old','zero','new','local'].map((id,i)=>({
    id, searchScoreId:i<4?'arxiv:'+id:undefined, impactRevision:id,
    impact:{score:1-i/10,rawScore:1-i/10},
  }));
  const input={query:'linear attention',citationSource:'OpenAlex'};
  const snapshot={
    topic:input.query,provider:'OpenAlex',complete:true,asOf:'2026-12-19',fetchedAt:'2026-12-19T10:00:00Z',fresh:true,
    rows:{
      'arxiv:old':{score:0.3,count:100,mean:280,n:500},
      'arxiv:new':{score:0.95,count:7,mean:2.3,n:93,partial:true},
      'arxiv:zero':{score:0,count:0,mean:2,n:31},
      'arxiv:unknown':{score:null,count:null,reason:'unmatched'},
    },
  };
  const scoring={versions:['v1'],origin:'https://example.test'};
  const calls=[];
  const fetch=async(url,init)=>{
    if(url==='/api/search?q=')return Response.json({scoring});
    assert.equal(url,'/api/search/citations');
    calls.push(JSON.parse(init.body));
    return Response.json(snapshot);
  };
  for(const [key,value] of Object.entries({window:win,document:doc,localStorage:win.localStorage,IS_REACT_ACT_ENVIRONMENT:true,fetch})){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  const root=createRoot(doc.querySelector('#root'));
  let ctl;
  function Surface(){
    ctl=useSearchScoring(true);
    return React.createElement('div',null,ctl.options,ctl.controls,...ctl.list(rows).map(p=>React.createElement('div',{key:p.id},ctl.badge(p))));
  }
  const ids=()=>ctl.list(rows).map(p=>p.id);
  const select=(label,value)=>act(async()=>{
    const el=doc.querySelector('select[aria-label="'+label+'"]');
    el.value=value;
    assert.equal(el.value,value);
    el.dispatchEvent(new win.Event('change',{bubbles:true}));
  });
  const click=selector=>act(async()=>doc.querySelector(selector).click());
  try{
    await act(async()=>root.render(React.createElement(Surface)));
    await act(async()=>ctl.accept(rows,scoring,input));
    assert.deepEqual(calls,[],'do not automatically look up citations before opt-in');
    await click('.score-toggle input');
    assert.deepEqual(calls,[{query:input.query,refresh:false}]);
    assert.equal(doc.querySelectorAll('.citation-count').length,3);
    assert.match(doc.body.textContent,/被引 0/);
    assert.match(doc.body.textContent,/暂无引用数据/);
    assert.match(doc.body.textContent,/同期窗口未满/);
    await select('排序','current');
    assert.deepEqual(ids(),['new','old','zero','unknown','local']);
    await select('最低当前影响力','0.9');
    assert.deepEqual(ids(),['new']);
    await select('排序','citations');
    assert.deepEqual(ids(),['old','new','zero','unknown','local']);
    await select('最低被引次数','0');
    assert.deepEqual(ids(),['old','new','zero']);
    await select('最低被引次数','50');
    assert.deepEqual(ids(),['old']);
    await select('排序','score');
    assert.deepEqual(ids(),rows.map(p=>p.id));
    await click('.citation-status [aria-expanded]');
    assert.match(doc.body.textContent,/linear attention/);
    await act(async()=>ctl.accept(rows,{...scoring,cacheOnly:true},{...input,citations:snapshot}));
    assert.equal(calls.length,1);
    assert.doesNotMatch(doc.body.textContent,/更新引用/);
    await act(async()=>ctl.accept(rows,scoring,{...input,citations:snapshot}));
    assert.equal(calls.length,1);
    globalThis.fetch=async()=>Response.json({error:'overloaded'},{status:429});
    await click('.citation-status button');
    assert.match(doc.body.textContent,/沿用上次结果/);
    assert.equal(doc.querySelectorAll('.citation-badge').length,3);
    await select('排序','current');
    await select('最低当前影响力','0.9');
    globalThis.fetch=async()=>Response.json({...snapshot,rows:{'arxiv:old':{count:4,score:null,n:17,reason:'small-sample'}}});
    await click('.citation-status button');
    assert.deepEqual(ids(),rows.map(p=>p.id),'clear obsolete estimate threshold on refresh');
    assert.equal(doc.querySelector('select[aria-label="排序"]').value,'score');
    assert.equal(ctl.filtered,false);
    await select('排序','citations');
    await select('最低被引次数','1');
    globalThis.fetch=async()=>Response.json({...snapshot,rows:{'arxiv:old':{count:null,score:null,reason:'no-count'}}});
    await click('.citation-status button');
    assert.deepEqual(ids(),rows.map(p=>p.id),'clear obsolete count threshold on refresh');
    assert.equal(ctl.filtered,false);
    let finish,signal;
    globalThis.fetch=(_,init)=>new Promise(resolve=>{signal=init.signal;finish=resolve;});
    await click('.citation-status button');
    await act(async()=>ctl.accept([rows.at(-1)],scoring));
    assert(signal.aborted);
    await act(async()=>finish(Response.json(snapshot)));
    assert.equal(doc.querySelector('.citation-status'),null);
    assert.equal(doc.querySelectorAll('.citation-count').length,0);
    await click('.score-toggle input');
    globalThis.fetch=fetch;
    await act(async()=>ctl.accept(rows,scoring,input));
    assert.equal(calls.length,1);
    await click('.score-toggle input');
    assert.equal(calls.length,2);
  }finally{
    await act(async()=>root.unmount());
    win.close();
  }
});
