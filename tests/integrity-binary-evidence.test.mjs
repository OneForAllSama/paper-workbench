import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReportedBinary } from '../server/integrity-binary-evidence.mjs';

const counts = 'The test set contained 100 positives and 100 negatives.';
const scores = 'Accuracy 85%, sensitivity 80%, specificity 90%.';
const passage = counts + ' ' + scores;
const values = {p:100,n:100,acc:0.85,sens:0.80,spec:0.90,eps:0.005};
const success = {status:'ok',inconsistent:false};

test('one explicit test set is checked once with the reported precision and no paper text', async t => {
  const check = t.mock.fn(async () => success);
  const signal = new AbortController().signal;
  const result = await checkReportedBinary('[p.1]\n'+passage.replace('sensitivity','\nsensitivity')+'\nReferences\n'+passage, signal, check);
  assert.deepEqual(result, {...success, values, evidence:passage});
  assert.equal(check.mock.callCount(),1);
  assert.deepEqual(check.mock.calls[0].arguments,[{...values,signal}]);
});

test('explicit binary abbreviations, Chinese labels and percentages keep their units', async () => {
  for (const sentence of [
    'Binary test set: P=100, N=100, spec=0.900, sens=0.800, acc=0.850.',
    '二分类测试集含 100 个正例和 100 个负例，准确率为 85.0%，敏感度为 80.0%，特异度为 90.0%。',
    'On the test cohort with 100 positive samples and 100 negative samples, we achieved accuracy of 85.0%, sensitivity of 80.0% and specificity of 90.0%.',
  ]) {
    const result = await checkReportedBinary(sentence,undefined,async () => success);
    assert.deepEqual(result, {...success, values:{...values,eps:0.0005},evidence:sentence});
  }
});

test('never mix rows, cohorts, averaging schemes, unknown precision or repeated metrics', async t => {
  const check = t.mock.fn();
  for (const text of [
    '', 'References\n'+passage, passage+'\n\n'+passage, passage.replace('test','validation'),
    counts+'\n\n'+scores, counts+' [p.2] '+scores, 'The results are 5-fold averages. '+passage,
    passage+' The reported scores are means over seeds.', passage.replace('85%','85% ± 2%'),
    passage.replace('85%','85% (95% CI 80%–90%)'), passage.replace('Accuracy','Balanced accuracy'),
    passage.replace('specificity','sensitivity'), passage.replace('Accuracy','Model A accuracy'),
    passage.replace('sensitivity','Group B sensitivity'), counts+' Model A. '+scores,
    passage.replace('100 negatives','0 negatives'), passage.replaceAll('100','600000'),
    passage.replace('85%','0.85'), passage.replace('85%','85.00%'), passage.replace('90%','190%'),
    passage.replace('90%','90% or 80%'), passage.replace('90%','90% and specificity 75%'),
    'Test set: p=100, n=100. '+scores, 'Other samples: 100 positives, 100 negatives. '+scores,
    'X'.repeat(600001)+'\n\n'+passage,
  ]) assert.equal(await checkReportedBinary(text,undefined,check),undefined,text.slice(0,180));
  assert.equal(check.mock.callCount(),0);
});

test('failed or malformed solvers leave an explicit unknown result and respect cancellation', async () => {
  for (const check of [async()=>({status:'ok'}), async()=>({status:'unavailable'}), async()=>{throw Error('failure');}])
    assert.deepEqual(await checkReportedBinary(passage,undefined,check),{values,evidence:passage,status:'unavailable'});
  const controller = new AbortController();
  await assert.rejects(checkReportedBinary(passage,controller.signal,async()=>{
    controller.abort();
    return success;
  }), {name:'AbortError'});
});

test('installed mlscorecheck distinguishes consistent and impossible printed values', {
  skip: !process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON,
},async () => {
  assert.equal((await checkReportedBinary(passage)).inconsistent,false);
  assert.equal((await checkReportedBinary(passage.replace('85%','91%'))).inconsistent,true);
});
