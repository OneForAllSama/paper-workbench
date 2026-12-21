import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {readFile} from 'node:fs/promises';
import {parseChart} from '../shared/reading-visuals.mjs';
import {libraryMatcher} from '../shared/library-match.mjs';
let js=ts.transpileModule(await readFile(new URL('../src/reading-figures.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
for(const name of ['mdast-util-from-markdown','micromark-extension-math','mdast-util-math'])js=js.replaceAll("'"+name+"'","'"+import.meta.resolve(name)+"'");
const {boundReadings,readingFigureSlots}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
const f={page:4,caption:'Figure 5. Results.',crop:{x:.2,y:.1,width:.5,height:.4}};
const table='\n\n| Metric | Condition | Value | Source |\n| --- | --- | ---: | --- |\n| Accuracy | 60% | 85.0% | Figure 5 · p.4 |';
test('figure readouts require matching figure identity, source page and crop; preserve trailing prose and source precision',()=>{
  const result=boundReadings(table+'\n\nNext paragraph.',f);
  assert.deepEqual(result.rows,[{metric:'Accuracy',condition:'60%',value:'85.0%'}]);
  assert.equal(result.length,table.length);
  assert.equal(boundReadings(table.replaceAll('\n','\r\n'),f).rows.length,1);
  for(const invalid of [table.replace('p.4','p.5'),table.replace('Figure 5','Figure 6'),table.replace('Figure','Table'),table.replace('85.0%','N/A'),table+'\n| Loss | x | 2% | Figure 1 · p.4 |',table+'\n| bad |'])assert.equal(boundReadings(invalid,f),undefined);
  assert.equal(boundReadings(table,{...f,crop:undefined}),undefined);
  assert.equal(boundReadings(table,{...f,caption:'Compare Figure 5.'}),undefined);
  assert.equal(readingFigureSlots('```\n:::figure x\n```').length,0);
});
test('a Chinese reading binds each measurement to the adjacent crop and keeps original precision',()=>{
 const markdown=[
  ':::figure example','',
  '| 指标 | 条件 | 读数 | 出处 |',
  '| --- | --- | ---: | --- |',
  '| 微调 | 遮挡 60% | 85.0% | 图 5 · p.4 |',
  '| 微调 | 遮挡 75% | 84.9% | 图 5 · p.4 |',
  '| 线性探测 | 遮挡 60% | 71.8% | 图 5 · p.4 |',
  '| 线性探测 | 遮挡 75% | 73.5% | 图 5 · p.4 |',
  '', '下一段正文。',
 ].join('\n');
 const [slot]=readingFigureSlots(markdown);
 const data=boundReadings(markdown.slice(slot.end),f);
 assert.equal(slot.id,'example');
 assert.deepEqual(data.rows.map(r=>r.value),['85.0%','84.9%','71.8%','73.5%']);
 assert.equal(markdown.slice(slot.end+data.length).trim(),'下一段正文。');
});
test('per-point chart origins survive parsing and invalid bindings are rejected',()=>{
 const chart={type:'bar',unit:'%',source:'Table 2',page:4,title:'Accuracy',data:[{label:'Baseline',value:5},{label:'Final',value:6,source:'Table 4',page:8}]};
 assert.deepEqual(parseChart(JSON.stringify(chart)),chart);
 for(const page of [0,-2,'4',1.4,1000000,null])assert.throws(()=>parseChart(JSON.stringify({...chart,page})));
});
test('library filters require every concept and offer a literal mode',()=>{
 const mixed=libraryMatcher('微调 linear probing');
 assert.ok(mixed.score('Fine-tuning vs linear probing')>0);
 assert.equal(mixed.score('Fine-tuning only'),0);
 assert.equal(libraryMatcher('微调 linear probing',false).score('Fine-tuning vs linear probing'),0);
 assert.ok(libraryMatcher('linear probing').score('线性探测')>0);
 assert.ok(libraryMatcher('MAE预训练').score('MAE pre-training')>0);
});

test('literal and bilingual library matches reject numerical substrings even in multi-term queries',()=>{
 for (const mixed of [true,false]) {
  for (const query of ['3.2%', 'Accuracy 3.2%','93','93.2','500']) {
   assert.equal(libraryMatcher(query,mixed).score('Accuracy 93.2% on 1,500 samples'),0,query);
  }
  assert.ok(libraryMatcher('Accuracy 3.2%',mixed).score('Accuracy 93.2% vs 3.2%')>0);
 }
});

test('numeric library queries keep detached signs and percentage symbols together',()=>{
 assert.equal(libraryMatcher('− 2.8%').score('− 3.2% and 2.8%'),0);
 assert.ok(libraryMatcher('-2.8%').score('− 2.8%')>0);
 assert.equal(libraryMatcher('2.8 %').score('2.8 units or 3.2%'),0);
 assert.equal(libraryMatcher('2.8%').score('±2.8%'),0);
});
