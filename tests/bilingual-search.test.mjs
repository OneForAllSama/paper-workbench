import test from 'node:test';
import assert from 'node:assert/strict';
import {bilingualHints, prepareBilingualSearch as prepare} from '../shared/bilingual-search.mjs';
import {searchPaperChunks} from '../server/question-context.mjs';
import {answerQuestion,questionContextDetails} from '../server/models.mjs';
import {defaultSettings} from '../server/storage.mjs';
import {createQuestionToolbox} from '../server/question-agent.mjs';

const paper = {
  id:'bilingual',title:'Experiments',abstract:'',authors:[],
  pages:[
    {number:2,text:'The encoder feeds the decoder.'},
    {number:7,text:'Fine-tuning and linear probing use a validation set.'},
    {number:9,text:'横轴为批大小。纵轴为验证准确率。'}
  ]
};
test('English and Chinese work in both directions, including words joined to Han text',()=>{
  const find=q=>searchPaperChunks(paper,q)[0]?.page;
  assert.equal(find('微调与linear probing'),7);
  assert.equal(find('y-axis表示什么'),9);
  assert.equal(find('batch size'),9);
  assert.equal(find('编码器与decoder'),2);
  assert.deepEqual(bilingualHints('微调fine-tuned线性探针'),['微调 / fine-tuning','线性探测 / linear probing']);
  assert.deepEqual(bilingualHints('unknownThing'),[]);
  assert.deepEqual(searchPaperChunks(paper,'模型训练耗时多少'),[]);
});

test('prefer multiple concepts and literal variants without inflating repeated synonyms',()=>{
  const plan=prepare('微调 linear probing');
  assert.ok(plan.score('微调') > plan.score('fine-tuning'));
  assert.ok(plan.score('fine-tuning and linear evaluation') > plan.score('微调 微调 微调'));
  assert.equal(plan.score('微调'),plan.score('微调 finetune finetuning'));
  assert.equal(prepare('编码器').score('Decoder and Autoencoders.'),0);
  assert.equal(prepare('纵轴').score('X-axis'),0);
  assert.equal(prepare('遮挡率').score('Mask tokens'),0);
  assert.equal(prepare('CIFAR-10').score('CIFAR-100'),0);
});

test('value and reference boundaries remain distinct across fullwidth and dash variants',()=>{
  const values='93.2%, −3.2%, +3.2%, 3.2%, 13.2%, 3.20%, ３.２％';
  assert.deepEqual(prepare('3.2%').matches(values).map(m=>m.text),['3.2%','３.２％']);
  assert.deepEqual(prepare('−3.2%').matches(values).map(m=>m.text),['−3.2%']);
  assert.deepEqual(prepare('1024').matches('1,024 10240 1024').map(m=>m.text),['1,024','1024']);
  assert.deepEqual(prepare('图3').matches('Figure 30, Fig. 3, Table 3, 图３。').map(m=>m.text),['Fig. 3','图３']);
  assert.deepEqual(prepare('Table 12').matches('表12与图12').map(m=>m.text),['表12']);
});

test('keep raw offsets on line-wrapped and normalized PDF text',()=>{
  const raw='前言：ﬁne-\ntuning and LINEAR PROBING are compared.';
  const q=prepare('微调 线性探针');
  const hits=q.matches(raw);
  assert.deepEqual(hits.map(m=>m.text),['ﬁne-\ntuning','LINEAR PROBING']);
  for(const h of hits) assert.equal(raw.slice(h.start,h.end),h.text);
  assert.deepEqual(q.matches(raw,1),hits.slice(0,1));
  assert.deepEqual(q.matches(raw,0),[]);
  assert.deepEqual(prepare('  ').matches(raw),[]);
});

test('local search tool preserves verbatim source spans and page numbers',async()=>{
  const execute=createQuestionToolbox({papers:[paper]});
  const {hits}=await execute('search_papers',{query:'批大小与validation accuracy'},10000);
  assert.equal(hits[0].page,9);
  assert.equal(hits[0].text,paper.pages[2].text.slice(hits[0].start,hits[0].end));
});

test('budgeted selection can retrieve translated terms deep in a long source',()=>{
  const text='Fine-tuning is evaluated on a separate validation set.';
  const long={...paper,pages:Array.from({length:12},(_,i)=>({
    number:i+1,text:'No relevant measurements here. '.repeat(140)+(i===9?text:'')
  }))};
  const c=questionContextDetails(long,'在哪个验证集做微调',undefined,8000);
  assert.ok(c.text.includes(text));
  assert.ok(c.text.includes('[p.10]'));
  assert.ok(c.text.length<=8000);
});

test('model-free extraction shows short Chinese evidence, translated matches and the real source only',async()=>{
  const unrelated={id:'other',title:'Other',abstract:'An entirely separate document.'};
  const local=question=>answerQuestion([unrelated,paper],question,[],defaultSettings,{
    forceExtractive:true,fetchImpl:()=>assert.fail('No external model')
  });
  const r=await local('validation accuracy');
  assert.match(r.content,/纵轴为验证准确率。/);
  assert.match(r.content,/\[p\.9\]/);
  assert.doesNotMatch(r.content,/横轴为批大小。/);
  assert.deepEqual(r.sources.map(s=>s.id),[paper.id]);
  const z=await local('微调与linear probing');
  assert.match(z.content,/微调 \/ fine-tuning/);
  assert.match(z.content,/Fine-tuning and linear probing use a validation set/);
  assert.match(z.content,/\[p\.7\]/);
  assert.match((await local('如何调节学习率')).content,/没有找到可靠的关键词匹配/);
});

test('bilingual search distinguishes signs, units and exponents even with PDF spacing',()=>{
 const source='− 2.8%, +2.8%, 2.8%, 2.8, 2.8e-3, 2.8 ‰';
 for(const query of ['2.8%', '2.8', '2.8e-3', '−2.8%', '2.8‰']){
  const hits=prepare(query).matches(source);
  assert.equal(hits.length,1,query);
  assert.equal(hits[0].text.replaceAll(' ',''),query);
 }
 assert.equal(prepare('3').score('2.8e-3'),0);
});
