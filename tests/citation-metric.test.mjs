import assert from 'node:assert/strict';
import test from 'node:test';
import { observedImpact, shiftMonths } from '../server/citation-metric.mjs';

const target = Object.freeze({ id:'paper', date:'2024-08-31', count:10 });
const asOf = '2025-02-28';
const peers = (n, count=5) => Array.from({length:n}, (_, i) =>
  ({ id:String(i), date:target.date, count }));

test('calendar month bounds clamp to month end in either direction', () => {
  assert.equal(shiftMonths('2024-08-31', -6), '2024-02-29');
  assert.equal(shiftMonths('2024-08-31', 6), '2025-02-28');
  assert.equal(shiftMonths('2023-11-30', 3), '2024-02-29');
  assert.equal(shiftMonths('2024-01-31', -1), '2023-12-31');
  assert.equal(shiftMonths('2024-02-29', 0), '2024-02-29');
  assert.equal(shiftMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(shiftMonths('2024-08-31', 1.5), null);
});

test('the date window is inclusive and estimates use valid unique peers, including zeros', () => {
  const records = Object.freeze([
    target, ...peers(18), {id:'1',date:target.date,count:90},
    {id:'early',date:'2024-02-28',count:90}, {id:'late',date:'2025-03-01',count:90},
    {id:'invalid',date:'2024-06-31',count:90},
    {id:'start',date:'2024-02-29',count:null}, {id:'start',date:'2024-02-29',count:0},
    {id:'end',date:asOf,count:10}, null, {id:'',date:asOf,count:10},
  ]);
  assert.deepEqual(observedImpact(target,records,asOf),{
    score:-Math.expm1(-2), mean:5, n:20, from:'2024-02-29', to:asOf, partial:false, reason:null,
  });
});

test('as-of is a hard upper bound for emerging papers and marks partial cohorts', () => {
  const current = observedImpact(target,[...peers(20),{id:'later',date:'2024-09-01',count:400}],target.date);
  assert.equal(current.partial,true);
  assert.equal(current.to,target.date);
  assert.equal(current.n,20);
  assert.equal(current.score,-Math.expm1(-2));
  assert.equal(observedImpact(target,peers(20),'2024-08-30').reason,'no-date');
});

test('unknown, malformed and non-calendar dates cannot create an impact score', () => {
  for (const day of [null,undefined,'2024','2024-6-1','2023-02-29','2024-00-10','2024-01-01T09:00:00Z']) {
    assert.equal(shiftMonths(day,1),null);
    assert.equal(observedImpact({...target,date:day},peers(20),asOf).reason,'no-date');
    assert.equal(observedImpact(target,peers(20),day).score,null);
  }
});

test('missing and invalid counts are excluded, never interpreted as zero', () => {
  for (const count of [null,undefined,'1',-1,0.1,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
    const missing=observedImpact({...target,count},peers(20),asOf);
    assert.equal(missing.reason,'no-count');
    assert.equal(missing.score,null);
    assert.equal(observedImpact(target,[...peers(19),{id:'other',date:asOf,count}],asOf).n,19);
  }
  assert.equal(observedImpact({...target,count:0},peers(20),asOf).score,0);
});

test('a small sample or an all-zero benchmark cannot identify an exponential rate', () => {
  assert.equal(observedImpact(target,[],asOf).mean,null);
  const small=observedImpact(target,peers(19),asOf);
  assert.equal(small.reason,'small-sample');
  assert.equal(small.score,null);
  const empty=observedImpact(target,peers(20,0),asOf);
  assert.equal(empty.reason,'zero-mean');
  assert.equal(empty.score,null);
  assert.equal(empty.mean,0);
});

test('cap applies to the first 1,000 usable peers in caller order', () => {
  const result=observedImpact(target,[target,...peers(1000),{id:'last',date:asOf,count:9999}],asOf);
  assert.equal(result.n,1000);
  assert.equal(result.mean,5);
});

test('tiny positive scores retain full precision', () => {
  const result=observedImpact({...target,count:1},peers(20,1e12),asOf);
  assert.equal(result.score,-Math.expm1(-1e-12));
});
