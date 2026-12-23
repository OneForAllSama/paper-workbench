import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeText, metacheckOrigin, runMetacheck } from '../server/integrity-text.mjs';
import { metacheckReady } from '../server/integrity-experiment.mjs';

test('only matched reproducibility evidence is present, with appendix but without references', () => {
  const report = analyzeText({text: `Algorithm 1: Gradient averaging
We train on a publicly available dataset and report train/test splits.
PyTorch 2.5.1 on 8 NVIDIA H100 GPUs with a batch size of 16.
References
[1] Other work https://github.com/their/project
Appendix A
Our implementation https://github.com/our/project`});
  assert.deepEqual(report.signals.map(s => s.key), ['pseudo','code','data','splits','dependencies','hardware','setup']);
  assert.ok(report.signals.every(s => s.evidence && s.evidence.length <= 175));
  assert.match(report.signals[1].evidence, /our\/project/);
  assert.doesNotMatch(report.signals[1].evidence, /their/);
  assert.ok(analyzeText({title:'Something', abstract:'No data released.'}).signals.every(s => !s.evidence));
  assert.ok(analyzeText({abstract:'We used PyTorch 2.1'}).signals.find(s => s.key === 'dependencies').evidence);
  assert.ok(!analyzeText({text:'We omit details.\nReferences\ngithub.com/their/project'}).signals[1].evidence);
});

test('named benchmarks, paired split names and used frameworks count as textual clues', () => {
  for (const text of [
    'MS COCO 2017 dataset. We train on the train2017 split and report on the val2017 split. We rely on MMDetection.',
    'We evaluate on ImageNet-1K. 1.2M training images and 50K validation images. We build upon PyTorch [1].',
  ]) {
    const {signals} = analyzeText({text});
    assert.deepEqual(signals.filter(s=>s.evidence).map(s=>s.key),['data','splits','dependencies']);
  }
  const weak = analyzeText({text:'PyTorch is a framework. We use transformers for the test set.\nReferences\nImageNet dataset. We use Keras.'});
  assert.ok(weak.signals.every(s=>!s.evidence));
});

test('reported scores in prose remain observations without a consistency verdict', () => {
  const {observations, deltas, metrics} = analyzeText({text:
    'An improvement of 1.2 AP. The network obtains 43.0 AP. It reaches 82.6% top-1 accuracy. '+
    'BLEU: 31.1. Improved by 0.4 mIoU.\nReferences\nAnother study: Recall 81%.'});
  assert.deepEqual(observations.map(s=>s.label+'='+s.value).sort(),['AP=43.0','BLEU=31.1','top-1 accuracy=82.6%']);
  assert.deepEqual(deltas,[]);
  assert.deepEqual(metrics,[]);
});

test('compute only explicitly labelled absolute changes with rounding tolerance', () => {
  const text = 'AP at IoU=0.75 is 44.5, but our method improves\nthis number by 1.0 to 45.5 AP.\n'+
    'BLEU increased from 24.0 to 26.1 by 2.0 points. mAP rose from 23.0 to 25.0, a gain of 3.0 mAP.';
  const {deltas} = analyzeText({text});
  assert.deepEqual(deltas.map(d=>[d.label,d.from,d.to,d.expected,d.reported,d.mismatch]),
    [['AP',44.5,45.5,1,1,false],['BLEU',24,26.1,2.1,2,false],['mAP',23,25,2,3,true]]);
  assert.match(deltas[0].evidence,/IoU=0\.75/);
  for (const unsupported of [
    'AP rose from 25.0 to 30.0 by 20%.',
    'F1 increased from 0.80 to 0.85 by 5 points.',
    'AP is 44.5, but our method improves this number by 1.0 to 45.5 BLEU.',
    'References\n'+text,
  ]) assert.deepEqual(analyzeText({text:unsupported}).deltas,[]);
  const many=analyzeText({text:(text+'\n').repeat(100)});
  assert.equal(many.deltas.length,40);
  assert.equal(many.metricsTruncated,true);
});

test('join numeric claims to one table only when metric, variant and both rows agree', () => {
  const table='Method #Param. FLOPs mIoU\nOther-T\n‡\n- - 41.0\nA-T 8M 20.9G 42.6\nB-T 8M 16.6G 43.3\nC-T 8M 14.9G 43.8\n';
  const claim='In the tiny size models, C outperforms A by 1.2 mIoU and 5G FLOPs, and B by 0.9 mIoU.';
  const {deltas} = analyzeText({text:table+claim});
  assert.deepEqual(deltas.map(d=>[d.label,d.expected,d.reported,d.mismatch]),
    [['mIoU · A-T → C-T',1.2,1.2,false],['mIoU · B-T → C-T',0.5,0.9,true]]);
  assert.match(deltas[1].evidence,/B-T 8M 16\.6G 43\.3.*C-T 8M 14\.9G 43\.8/);
  for (const text of [
    table+'C-T 8M 18.0G 42.1\n'+claim,
    table+table+claim,
    table.replace('C-T','Method #Param. FLOPs mIoU\nC-T')+claim,
    table+claim.replace('tiny','small'),
    table.replace('mIoU','AP')+claim,
    table.replace('mIoU','AP mIoU')+claim,
    table.replace('C-T','C')+claim,
    table+'References\n'+claim,
  ]) assert.deepEqual(analyzeText({text}).deltas,[],text);
});

test('front matter is kept separate from cited DOI identifiers and acknowledgements', () => {
  const input = `Title
https://doi.org/10.2345/Example
Abstract
We use data from doi:10.4444/other.
7. References
[1] DOI:10.2345/EXAMPLE
[2] https://doi.org/10.3456/abc(123).
[3] 10.3456/ABC(123)
[4] (10.4567/2026.1).
Appendix
10.4567/appendix`;
  const result = analyzeText({text:input});
  assert.equal(result.doi, '10.2345/example');
  assert.deepEqual(result.referenceDois, ['10.3456/abc(123)', '10.4567/2026.1']);
  assert.equal(analyzeText({text:'Abstract\nDOI: 10.7777/example'}).doi, undefined);
  assert.equal(analyzeText({text:'DOI: 10.7777/a\nDOI: 10.7777/b'}).doi, undefined);
  assert.deepEqual(analyzeText({text:'参考文献：\n10.1234/ref。'}).referenceDois, ['10.1234/ref']);
  assert.deepEqual(analyzeText({text:'Many references [1] are known, e.g. 10.2222/x.'}).referenceDois, []);
});

test('one binary F1 discrepancy, rounding tolerances, alternate ordering and vertical text', () => {
  const result = analyzeText({text:`Precision 90%, Recall 80%, F1 92%.
F1: 0.847, precision: 0.90, recall: 0.80.
P=0.90 R=0.80 F1=0.851
精确率 90%
召回率 80%
F1 为 84.71%
`});
  assert.deepEqual(result.metrics.map(m => m.mismatch), [true,false,false,false]);
  assert.ok(Math.abs(result.metrics[0].expected - 0.8470588) < 1e-6);
  assert.equal(result.metrics[0].reported, 0.92);
  assert.match(result.metrics[0].evidence, /92%/);
});

test('skip averaged, ambiguous, malformed, and cross-group metric rows', () => {
  for (const text of [
    'Macro-F1: 92% Precision: 90% Recall: 80%',
    'Average precision 0.9, recall 0.8, F1 0.92',
    'P=0.90 R=0.80 F1=0.92 ± 0.02',
    'P=0.90 R=0.80 F1=0.92 (5-fold)',
    'P=0.90 R=0.80 F1=92%',
    'P=0.90 R=0.80 F1=92',
    'P=0.90 R=0.80 F1=0.92 P=0.75',
    'P=0 R=0 F1=1',
    'P=200% R=80% F1=92%',
    'References\nP=90% R=80% F1=92%',
  ]) assert.deepEqual(analyzeText({text}).metrics, [], text);
});

test('aligned result tables retain row and headers, missing labels yield no metrics', () => {
  const report = analyzeText({text: `| Model | Precision | Recall | F1 |
| --- | --- | --- | --- |
| A | 90 | 80 | 92 |
| B | 90 | 80 | 84.71 |
| Mean | 90 | 80 | 92 |`});
  assert.deepEqual(report.metrics.map(m => m.mismatch), [true,false]);
  assert.equal(report.metricsSkipped, 1);
  assert.match(report.metrics[0].evidence, /Precision.*A/);
  assert.deepEqual(analyzeText({text:'Model Accuracy Loss F1\nA 0.8 0.9 0.7'}).metrics, []);
});

test('compares unambiguous static training values but never executes supplied text', () => {
  const text = 'Learning rate of 1e−6, optimizer AdamW, batch size 32, seed 42, training steps 10000, weight decay 0.1, epochs 5.';
  const configText = `{"learning_rate": 5e-7, "optimizer":"AdamW", "num_train_epochs": 5}
--batch-size 16 --seed 42 --max_steps 10000
weight_decay = 1e-1 # batch_size = 200
throw Error("never execute")`;
  const { configs } = analyzeText({text, configText});
  assert.equal(configs.length, 7);
  assert.deepEqual(configs.filter(c => c.mismatch).map(c => c.key), ['learning_rate','batch_size']);
  assert.deepEqual(analyzeText({text:'lr=1e-5 then lr=1e-6',configText:'lr=5e-7'}).configs, []);
  assert.deepEqual(analyzeText({text:'lr=1e-5',configText:'lr=2 * 1e-5'}).configs, []);
  assert.deepEqual(analyzeText({text:'batch size 32',configText:'micro_batch_size=64'}).configs, []);
});

test('large input and reference count have explicit bounds', () => {
  const report = analyzeText({text:'X'.repeat(601000)});
  assert.ok(report.truncated);
  const refs = Array.from({length:210}, (_,i) => '10.1234/ref' + i).join('\n');
  const many = analyzeText({text:'References\n'+refs});
  assert.equal(many.referenceDois.length, 200);
  assert.ok(many.referencesTruncated);
});

const endpoint = 'http://127.0.0.1:8010/api/check';
const pdfBytes = Buffer.from('%PDF-synthetic sample');
const local = {status:'ok',local:true,grobid:'local',convert_backup:'none'};
function setup(t) {
  const previous = process.env.PAPER_WORKBENCH_METACHECK_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.PAPER_WORKBENCH_METACHECK_URL;
    else process.env.PAPER_WORKBENCH_METACHECK_URL = previous;
  });
  process.env.PAPER_WORKBENCH_METACHECK_URL = endpoint;
}

test('Metacheck requires a strict loopback endpoint and rejects remote conversion before upload', async t => {
  setup(t);
  for (const url of ['', 'http://example.org/api/check', endpoint+'?url=abc', endpoint+'#token', endpoint.replace('127.', 'key@127.')]) {
    process.env.PAPER_WORKBENCH_METACHECK_URL = url;
    assert.equal(metacheckOrigin(), null);
    assert.equal((await runMetacheck({pdfBytes})).status, 'disabled');
  }
  process.env.PAPER_WORKBENCH_METACHECK_URL = endpoint;
  let attempts = 0;
  for (const health of [{}, {...local,local:false}, {...local,grobid:'remote'}, {...local,convert_backup:'surf'}]) {
    const result = await runMetacheck({pdfBytes, fetchImpl:async () => { attempts++; return Response.json(health); }});
    assert.equal(result.status, 'unavailable');
  }
  assert.equal(attempts, 4);
  assert.equal((await runMetacheck({pdfBytes:Buffer.from('not pdf')})).status, 'invalid');
});

test('Metacheck readiness probes only local health and rechecks conversion before each upload',async t=>{
  setup(t);
  const calls=[];
  let health=local;
  const fetchImpl=async(url,opts)=>{
    calls.push({url,opts});
    return Response.json(health);
  };
  assert.equal(await metacheckReady({fetchImpl}),true);
  for (const invalid of [{...local,bibr:true},{...local,grobid:'none'},{...local,grobid:'remote'},{...local,draining:true},
    {...local,convert_backup:'surf'}, {...local,local:false}]) {
    health=invalid;
    assert.equal(await metacheckReady({fetchImpl}),false);
    assert.equal((await runMetacheck({pdfBytes,fetchImpl})).status,'unavailable');
  }
  assert.equal(await metacheckReady({fetchImpl:async()=>{throw new Error('connection refused');}}),false);
  assert.equal(calls.length,13);
  for(const {url,opts} of calls){
    assert.equal(url,'http://127.0.0.1:8010/api/health');
    assert.equal(opts.body,undefined);
    assert.equal(opts.redirect,'error');
  }
});

test('Metacheck ignores failed R modules and duplicate summaries even on HTTP success',async t=>{
  setup(t);
  const modules=[{module:'marginal',summary_text:'Error running module'}];
  const fetchImpl=async url=>Response.json(url===endpoint?{modules}:local);
  assert.deepEqual(await runMetacheck({pdfBytes,fetchImpl}),{status:'unavailable',checks:[]});
  modules.push({module:'stat_check',summary_text:'One test found.'},{module:'stat_check',summary_text:'Duplicate.'});
  assert.deepEqual(await runMetacheck({pdfBytes,fetchImpl}),{status:'ok',checks:[{key:'stat_check',detail:'One test found.'}]});
});

test('Metacheck sends a generic PDF name and a limited module set, excludes file execution and raw server output', async t => {
  setup(t);
  let attempts = 0;
  const result = await runMetacheck({pdfBytes, fetchImpl:async (url,opts) => {
    attempts++;
    assert.equal(opts.redirect, 'error');
    if (attempts === 1) {
      assert.equal(url, 'http://127.0.0.1:8010/api/health');
      return Response.json(local);
    }
    assert.equal(url, endpoint);
    assert.equal(opts.method, 'POST');
    for (const field of ['report','paper','crossref','run_code']) assert.equal(opts.body.get(field),'false');
    assert.equal(opts.body.get('file').name,'paper.pdf');
    assert.equal(opts.body.get('file').type,'application/pdf');
    assert.ok(!opts.body.get('modules').includes('repo_check'));
    return Response.json({paper_info:{title:'private'},report_html:'unsafe',
      modules:{stat_check:{summary_text:'Check    p.'}, power:{summary_text:'not requested'}}});
  }});
  assert.deepEqual(result, {status:'ok',checks:[{key:'stat_check',detail:'Check p.'}]});
  assert.equal(attempts, 2);
});

test('Metacheck returns a neutral unavailable status on bad output and honors cancellation', async t => {
  setup(t);
  const signal = AbortSignal.abort();
  await assert.rejects(runMetacheck({pdfBytes,signal}), {name:'AbortError'});
  assert.deepEqual(await runMetacheck({pdfBytes,fetchImpl:async () => Response.json({error:'secret'})}),
    {status:'unavailable',checks:[]});
});

test('binary solver validates settings, bounds, and numerical values before running', async t => {
  const {checkBinary,hasMlscorecheck} = await import('../server/integrity-experiment.mjs');
  const previous = process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON;
  t.after(() => {
    if (previous === undefined) delete process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON;
    else process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON = previous;
  });
  const valid = {p:100, n:100, acc:.85, sens:.8, spec:.9, eps:.005};
  for (const path of ['', 'python3', './python', '/invalid/python/']) {
    process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON = path;
    assert.equal(hasMlscorecheck(), false);
    assert.deepEqual(await checkBinary(valid), {status:'unavailable'});
  }
  process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON = process.execPath;
  assert.equal(hasMlscorecheck(), true);
  for (const item of [{acc:101}, {p:-1}, {n:0}, {eps:-.1}, {spec:'0.8'}, {sens:NaN},
    {n:5.2}, {p:1e6}, {p:500_000,n:500_000,eps:.05}]) {
    assert.deepEqual(await checkBinary({...valid,...item,signal:AbortSignal.abort()}), {status:'unavailable'});
  }
  await assert.rejects(checkBinary({...valid,signal:AbortSignal.abort()}), {name:'AbortError'});
});

test('optional installed mlscorecheck compares one consistent and one impossible set of binary metrics', {
  skip: !process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON,
}, async () => {
  const {checkBinary} = await import('../server/integrity-experiment.mjs');
  const testset = {p:100, n:100, sens:.8, spec:.9, eps:.005};
  assert.deepEqual(await checkBinary({...testset,acc:.85}), {status:'ok', inconsistent:false});
  assert.deepEqual(await checkBinary({...testset,acc:.90}), {status:'ok', inconsistent:true});
});

test('pasted references, Markdown metric rows and training duration in prose', () => {
  const refs = analyzeText({text:'[1] Foo. doi:10.1234/a\n[2] Bar. https://doi.org/10.5678/b'});
  assert.deepEqual(refs.referenceDois, ['10.1234/a','10.5678/b']);
  assert.equal(refs.doi, undefined);
  const result = analyzeText({text:'We train for 300 epochs.\n| **Precision** | 90% |\n| Recall | 80% |\n| F1 | 92% |', configText:'num_epochs=100'});
  assert.ok(result.metrics[0].mismatch);
  assert.deepEqual(result.configs,[{key:'epochs',paper:'300',code:'100',mismatch:true}]);
  assert.deepEqual(analyzeText({text:'Metrics averaged over five seeds.\nP R F1\n90 80 92'}).metrics, []);
});
