import assert from 'node:assert/strict';
import test from 'node:test';
import { semanticCitations } from '../server/semantic-citations.mjs';

const paper = arxivId => ({ arxivId, id:'arxiv:' + arxivId, publishedAt:'2020-01-01T00:00:00Z', title:'Never sent' });
const row = (paperId, arxiv, publicationDate, citationCount) =>
  ({ paperId, externalIds:{ ArXiv:arxiv }, publicationDate, citationCount });
const target = row('target', '2308.00442', '2023-08-31', 3);
const defaults = { papers:[paper('2308.00442v2')], topic:'linear attention', asOf:'2025-01-01' };

function fixture(replies, options = {}) {
  const calls = [];
  const request = async (url, init) => {
    const reply = replies[calls.length];
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, run:() => semanticCitations({ ...defaults, ...options, request }) };
}

test('batch resolves versioned and legacy arXiv IDs exactly, never by position or title', async () => {
  const ids = ['2308.00442v2','2308.00442v1','hep-th/9901001','2201.11111','2202.22222'];
  const { calls, run } = fixture([
    [null, row('other','2202.22223','2023-01-01',1000), row('legacy','hep-th/9901001v2','2023-09-30',0),
      { paperId:'no-external-id',title:'Never sent',citationCount:95 }, target],
    { data:[] },
  ], { papers:ids.map(paper) });
  const { targets, complete } = await run();
  assert.equal(complete, true);
  assert.equal(targets.size, 3);
  assert.deepEqual(targets.get(ids[0]), { id:'target', date:'2023-08-31', count:3 });
  assert.deepEqual(targets.get(ids[1]), targets.get(ids[0]));
  assert.deepEqual(targets.get(ids[2]), { id:'legacy', date:'2023-09-30', count:0 });
  assert.equal(calls.length, 2);
  const [{ url, init }, bulk] = calls;
  assert.equal(url.origin + url.pathname, 'https://api.semanticscholar.org/graph/v1/paper/batch');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(init.body), { ids:[
    'ARXIV:2308.00442','ARXIV:hep-th/9901001','ARXIV:2201.11111','ARXIV:2202.22222',
  ] });
  assert.equal(url.searchParams.get('fields'), 'externalIds,publicationDate,citationCount');
  assert.equal(bulk.url.searchParams.get('publicationDateOrYear'), '2023-02-28:2024-03-30');
});

test('merged inclusive windows use source dates, clip to asOf, and follow opaque tokens', async () => {
  const cursor = 'abc+/=?&x=9';
  const peer = row('peer', null, '2023-02-28', 0);
  const { calls, run } = fixture([
    [target, row('later', '2412.0001','2024-12-31',4)],
    { total:1, data:[peer], token:cursor },
    { total:7, data:[peer, { paperId:'unknown', year:2024, citationCount:null }], token:null },
    { data:[row('last',null,'2025-01-01',7)] },
  ], { papers:[paper('2412.0001v5'), ...defaults.papers] });
  const result = await run();
  assert.equal(result.complete, true);
  assert.deepEqual(result.peers, [
    { id:'peer',date:'2023-02-28',count:0 }, { id:'unknown',date:null,count:null }, { id:'last',date:'2025-01-01',count:7 },
  ]);
  const pages = calls.slice(1).map(({ url }) => url);
  assert.deepEqual(pages.map(url => url.searchParams.get('token')), [null,cursor,null]);
  assert.deepEqual(pages.map(url => url.searchParams.get('publicationDateOrYear')), [
    '2023-02-28:2024-02-29','2023-02-28:2024-02-29','2024-06-30:2025-01-01',
  ]);
  for (const url of pages) {
    assert.equal(url.origin + url.pathname, 'https://api.semanticscholar.org/graph/v1/paper/search/bulk');
    assert.equal(url.searchParams.get('query'), '"linear attention"');
    assert.equal(url.searchParams.get('sort'), 'paperId:asc');
    assert.equal(url.searchParams.has('minCitationCount'), false);
  }
});

test('invalid citation counts and incomplete dates remain unknown without arXiv date substitution', async () => {
  for (const count of [null, undefined, -1, '2', 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { calls, run } = fixture([[{ ...target, publicationDate:'2023-02-29', year:2023, citationCount:count }]]);
    const { targets } = await run();
    assert.deepEqual(targets.get('2308.00442v2'), { id:'target', date:null, count:null });
    assert.equal(calls.length, 1);
  }
});

test('conflicting Semantic Scholar identifiers never supply a target count', async () => {
  const { calls, run } = fixture([[target, { ...target, paperId:'different', citationCount:50 }, target]]);
  assert.equal((await run()).targets.size, 0);
  assert.equal(calls.length, 1);
});

test('failed, malformed or repeating pages never expose a partial comparison group', async () => {
  for (const last of [new Error('rate limited'), {}, { data:[null] }, { data:[], token:42 }, { data:[], token:'repeat' }]) {
    const { run } = fixture([[target], { data:[target], token:'repeat' }, last]);
    const result = await run();
    assert.equal(result.complete, false);
    assert.deepEqual(result.peers, []);
    assert.equal(result.targets.get('2308.00442v2').count, 3);
  }
});

test('the request budget includes batch lookups and discards truncated pages', async () => {
  const pages = Array.from({ length:12 }, (_, i) => ({ data:[target], token:'cursor' + i }));
  const { calls, run } = fixture([[target], ...pages]);
  const result = await run();
  assert.equal(calls.length, 12);
  assert.equal(result.complete, false);
  assert.deepEqual(result.peers, []);
  assert.equal(result.targets.size, 1);
});

test('a failed first lookup and a cancelled search remain visible to the caller', async () => {
  const unavailable = Object.assign(new Error('rate limited'), { status:429 });
  await assert.rejects(fixture([unavailable]).run(), unavailable);
  const abort = new DOMException('cancelled', 'AbortError');
  await assert.rejects(fixture([[target], abort]).run(), { name:'AbortError' });
});

test('batch sizes stay within the documented limit and malformed identifiers never leave the client', async () => {
  const papers = Array.from({ length:501 }, (_, i) => paper('2308.' + String(i).padStart(5,'0')));
  papers.push(paper('2308.00442v2?secret'), paper('https://example.org/'));
  const { calls, run } = fixture([[],[]], { papers });
  await run();
  assert.deepEqual(calls.map(({ init }) => JSON.parse(init.body).ids.length), [500,1]);
  assert.ok(calls.every(({ init }) => !/secret|example\.org|Never sent/.test(init.body)));
});
