import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { arxivCache } from '../server/arxiv-cache.mjs';
import { createApp } from '../server/index.mjs';
import { parseArxivFeed } from '../server/ingest.mjs';
import { ApiError } from '../server/network.mjs';

const xml = '<feed><entry><id>https://arxiv.org/abs/hep-th/9901001v2</id>' +
  '<title>Public Synthetic Retrieval Study</title><summary>A synthetic abstract.</summary>' +
  '<author><name>Sample Author</name></author><category term="cs.IR"/></entry></feed>';
const papers = parseArxivFeed(xml);
const query = 'PRIVATE_QUERY';
const file = 'arxiv-search.sqlite';

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'arxiv-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function search(app, source = 'arxiv', q = query, policy = '') {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  req.url = '/api/search?source=' + source + '&q=' + encodeURIComponent(q) + '&cache=' + encodeURIComponent(policy);
  req.headers = { host: 'localhost' };
  req.method = 'GET';
  req.complete = true;
  req.push(null);
  return new Promise((resolve, reject) => {
    res.end = chunk => resolve({ status: res.statusCode, ...JSON.parse(chunk.toString()) });
    app(req, res, reject);
  });
}

test('disk holds only canonical public arXiv metadata under an exact query hash', async t => {
  const dir = await directory(t);
  const cache = arxivCache(dir);
  const time = Date.now();
  const privatePaper = {...papers[0], remote:false, title:'PRIVATE_TITLE', abstract:'PRIVATE_ABSTRACT'};
  assert.equal(cache.put(query, { time, papers:[privatePaper] }), false);
  assert.equal(cache.get(query), undefined);
  assert.ok(cache.put(query, {time, papers:[
    privatePaper,
    {...papers[0], source:'pdf', abstract:'PRIVATE_PDF'},
    {...papers[0], url:'https://example.test/PRIVATE'},
    {...papers[0], id:'PRIVATE_LOCAL_ID'},
    {...papers[0], notes:'PRIVATE_NOTES', impactRevision:'PRIVATE_REV', favorite:true},
  ]}));
  const reopened = arxivCache(dir);
  assert.deepEqual(reopened.get(query), {time, papers});
  assert.equal(reopened.get(query.toLowerCase()), undefined);
  assert.doesNotMatch((await readFile(join(dir, file))).toString(), /PRIVATE/);
  if (process.platform !== 'win32') assert.equal((await stat(join(dir,file))).mode & 0o077, 0);
});

test('100-query and 24-hour bounds survive a restart and never extend on a cache hit', async t => {
  const dir = await directory(t);
  const cache = arxivCache(dir);
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  for (let i = 0; i <= 100; i++) assert.ok(cache.put('q' + i, {time:start, papers}));
  assert.equal(cache.get('q0'), undefined);
  const reopened = arxivCache(dir);
  assert.equal(reopened.get('q0'), undefined);
  assert.deepEqual(reopened.get('q1'), {time:start, papers});
  clock.mock.mockImplementation(() => start + 60_000);
  assert.equal(reopened.get('q1', {freshOnly:true}), undefined);
  assert.deepEqual(reopened.get('q1'), {time:start, papers});
  clock.mock.mockImplementation(() => start + 86_400_000);
  assert.equal(reopened.get('q1'), undefined);
  assert.equal(arxivCache(dir).get('q100'), undefined);
  assert.equal(cache.put(query, {time:start, papers}), false);
});

test('search reads fresh results on restart, refreshes after a minute and marks offline fallback', async t => {
  const dataDir = await directory(t);
  let calls = 0, offline = false;
  const download = async () => {
    calls++;
    if (offline) throw new ApiError('arXiv offline', 502);
    return {buffer:Buffer.from(xml)};
  };
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const app = await createApp({dataDir, download});
  const first = await search(app);
  assert.equal(first.papers[0].searchScoreId, papers[0].id);
  assert.equal(calls, 1);
  const reopened = await createApp({dataDir, download});
  assert.deepEqual(await search(reopened), first);
  assert.equal(calls, 1);
  clock.mock.mockImplementation(() => now + 60_000);
  assert.deepEqual(await search(reopened), first);
  assert.equal(calls, 2);
  offline = true;
  clock.mock.mockImplementation(() => now + 120_001);
  const restarted = await createApp({dataDir, download});
  const local = await search(restarted, 'local');
  assert.deepEqual(local.papers, []);
  assert.equal(calls, 2);
  const fallback = await search(restarted, 'all');
  assert.equal(calls, 3);
  assert.deepEqual(fallback.papers, first.papers);
  assert.match(fallback.warnings[0], /cached results.*24 hours/);
  assert.equal((await search(restarted, 'arxiv', 'unrelated')).status, 502);
  clock.mock.mockImplementation(() => now + 86_460_000);
  assert.equal((await search(restarted)).status, 502);
  assert.equal(restarted.locals.store.data.papers.length, 0);
});

test('a damaged optional disk cache does not block a live search or fresh memory hit', async t => {
  const dataDir = await directory(t);
  await writeFile(join(dataDir, file), 'not a database');
  let count = 0;
  const app = await createApp({dataDir, download:async () => {
    count++;
    return {buffer:Buffer.from(xml)};
  }});
  assert.equal((await search(app)).papers.length, 1);
  assert.equal((await search(app)).papers.length, 1);
  assert.equal(count, 1);
});

test('an offline preview and cache links never fetch misses or allow automatic model calls', async t => {
  const dataDir = await directory(t);
  const time = Date.now()-120000;
  assert.ok(arxivCache(dataDir).put(query,{time,papers}));
  let calls=0;
  const download=async()=>{calls++; throw new ApiError('offline',502);};
  for (const searchOffline of [true,false]) {
    const app=await createApp({dataDir,download,searchOffline});
    const policy=searchOffline?'refresh':'only';
    const hit=await search(app,'all',query,policy);
    assert.equal(hit.papers[0].id,papers[0].id);
    assert.equal(hit.scoring.cacheOnly,true);
    assert.deepEqual(hit.searchStatus,{kind:'cached',time,offline:searchOffline});
    const miss=await search(app,'all','unseen',policy);
    assert.deepEqual(miss.papers,[]);
    assert.equal(miss.searchStatus.kind,'miss');
  }
  assert.equal(calls,0);
});

test('prefer returns recent papers immediately and refresh rejects invalid upstream XML without losing results', async t => {
  const dataDir=await directory(t);
  const time=Date.now()-120000;
  arxivCache(dataDir).put(query,{time,papers});
  let calls=0;
  const app=await createApp({dataDir,download:async()=>{
    calls++;
    return {buffer:Buffer.from('<html><body>Service temporarily unavailable</body></html>')};
  }});
  const hit=await search(app,'all',query,'prefer');
  assert.equal(calls,0);
  assert.equal(hit.searchStatus.kind,'cached');
  const refresh=await search(app,'all',query,'refresh');
  assert.equal(calls,1);
  assert.deepEqual(refresh.searchStatus,{kind:'fallback',time});
  assert.deepEqual(refresh.papers,hit.papers);
  assert.equal((await search(app,'all','uncached','refresh')).searchStatus.kind,'partial');
  assert.deepEqual(parseArxivFeed('<feed/>'),[]);
  assert.throws(()=>parseArxivFeed('<feed><entry>'),/unreadable/);
  assert.throws(()=>parseArxivFeed('<feed><entry><title>Error</title></entry></feed>'),/valid paper/);
});
