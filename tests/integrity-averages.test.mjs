import test from 'node:test';
import assert from 'node:assert/strict';
import {checkAverages} from '../server/integrity-averages.mjs';

const table = [
  'News. TaskA TaskA TaskB TaskC Avg.',
  'Scale Model ppl ↓ ppl ↓ acc ↑ acc norm ↑ acc ↑ ↑',
  '200M Params Model++ 17.2 35.0 45.3 61.2 65.6 57.4',
  '20B Tokens Another 24.0 38.2 45.3 61.2 65.6 55.4',
  'Table 4: Evaluation on our test set. The last column shows the average over all',
  'benchmarks that use (normalized) accuracy as the metric.',
].join('\n');

test('accuracy mean matches columns by explicit metric, not by task name, and excludes perplexities',()=>{
  const rows = checkAverages(table);
  assert.equal(rows.length,2);
  assert.match(rows[0].label,/Table 4.*Model\+\+/);
  assert.deepEqual(rows[0].values,[45.3,61.2,65.6]);
  assert.equal(rows[0].expected,57.366667);
  assert.equal(rows[0].reported,57.4);
  assert.deepEqual(rows.map(r=>r.mismatch),[false,true]);
  assert.match(rows[1].evidence,/ppl ↓.*Another.*accuracy/);
});

test('shot labels, unspaced arrows, missing perplexity and varying printed precision',()=>{
  const rows = checkAverages([
    'Model X Y Z Average',
    'acc↑ ppl↓ acc_norm↑',
    '0-shot',
    'Tiny 350M 44.0 31.2 55.0 49.6',
    '5-shot',
    'B 1.3B 44.0 - 55.0 49.7',
    'C 1.3B 44.0 - 55 49.7',
    'Table 10. Results. The final column reports the mean of all accuracies.',
  ].join('\n'));
  assert.equal(rows.length,3);
  assert.match(rows[1].label,/5-shot.*B 1.3B/);
  assert.deepEqual(rows[1].values,[44,55]);
  assert.deepEqual(rows.map(r=>r.mismatch),[false,true,false]);
});

test('skip unclear averaging rule, mixed units, unsupported or misaligned tables',()=>{
  for (const [pattern,replace] of [
    [/Table 4:.*/,''],['average','weighted average'],['average','geometric mean'],
    ['all','selected'], ['as the metric.', 'as the metric except TaskB.'],
    ['accuracy','precision'], ['acc norm ↑','F1 ↑'], ['acc norm ↑','acc ↓'],
    ['acc norm ↑',''], ['TaskB','TaskA'], ['TaskB','TaskB Title'], ['Avg.','Score'],
    [/45.3/g,'-'], [/45.3/g,'0.453'], [/65.6/g,'165.6'], [/65.6/g,'9.1 65.6'],
    ['Table 4:', 'Figure 4:'], ['Table 4:', '[p.5]\nTable 4:'],
  ]) assert.deepEqual(checkAverages(table.replace(pattern,replace)),[],String(pattern)+' → '+replace);
});

test('keep neighboring valid rows when accuracy is missing and limit output size',()=>{
  const one = checkAverages(table.replace('45.3','-'));
  assert.equal(one.length,1);
  assert.match(one[0].label,/Another/);
  assert.equal(checkAverages((table+'\n').repeat(40)).length,24);
  assert.deepEqual(checkAverages(),[]);
});
