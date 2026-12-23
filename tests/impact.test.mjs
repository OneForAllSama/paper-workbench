import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createApp } from '../server/index.mjs';
import { impactFields } from '../server/impact.mjs';
import { publicPaper, Store } from '../server/storage.mjs';

const source = {
  id: 'synthetic', title: 'Learning   with\nSynthetic Data', abstract: 'example '.repeat(50).trim(),
  authors: ['PRIVATE_AUTHOR'], tags: ['PRIVATE_TAG'], text: 'PRIVATE_BODY', source: 'pdf', abstractIsExcerpt: false,
};
const url = '/api/papers/synthetic/impact';
const consent = paper => ({ consent: true, revision: impactFields(paper).impactRevision });
const space = 'https://ssocean-newborn-article-impact-predict.hf.space';
const completed = (success, output) => new Response('data: ' + JSON.stringify({
  msg: 'process_completed', event_id: 'job1', success, output,
}) + '\n\n');
const reply = () => completed(true, { data: [{ data: [['Raw Score', 0], ['Final Score', 0.55]] }] });

// Exercise Express routing, JSON parsing and error handling without opening a port.
function call(app, path, data) {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  req.url = path;
  req.headers = { host: 'localhost' };
  req.method = data === undefined ? 'GET' : 'POST';
  if (data !== undefined) {
    const raw = typeof data === 'string' ? data : JSON.stringify(data);
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(Buffer.byteLength(raw));
    req.push(raw);
  }
  req.complete = true;
  req.push(null);
  const result = new Promise((resolve, reject) => {
    res.end = chunk => resolve({ status: res.statusCode, body: JSON.parse(chunk.toString()) });
    app(req, res, reject);
  });
  return { result, close: () => res.emit('close') };
}

async function fixture(t, respond = reply, download) {
  const dataDir = await mkdtemp(join(tmpdir(), 'workbench-impact-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const calls = [];
  const app = await createApp({ dataDir, download, fetchImpl: async (address, init) => {
    calls.push({ address: String(address), ...init });
    if (String(address) === space + '/config') return Response.json({ dependencies: [{ id: 2, api_name: 'predict' }] });
    return init.method === 'POST' ? Response.json({ event_id: 'job1' }) : respond(init);
  } });
  const store = app.locals.store, paper = structuredClone(source);
  store.data.papers.push(paper);
  const post = (data = consent(paper), path = url) => call(app, path, data).result;
  return { app, paper, store, calls, post };
}

test('sends only normalized metadata after consent and persists a revision-bound public score', async t => {
  const { app, paper, store, calls, post } = await fixture(t);
  const initial = (await call(app, '/api/papers').result).body.papers[0];
  assert.equal(initial.impactRevision, consent(paper).revision);
  assert.equal(initial.impact, undefined);
  assert.equal(calls.length, 0);
  const { status, body } = await post();
  assert.equal(status, 200);
  assert.equal(body.cached, false);
  assert.deepEqual(body.impact, { score: 0.55, rawScore: 0, model: 'ssocean/NAIP', createdAt: body.impact.createdAt });
  assert.ok(Number.isFinite(Date.parse(body.impact.createdAt)));
  const payload = JSON.parse(calls[1].body);
  assert.match(payload.session_hash, /^[0-9a-f-]{36}$/);
  assert.deepEqual(payload, { data: ['Learning with Synthetic Data', source.abstract, 'v1'], fn_index: 2, session_hash: payload.session_hash });
  assert.deepEqual(calls.map(c => [c.method, c.address]), [
    ['GET', space + '/config'], ['POST', space + '/gradio_api/queue/join'],
    ['GET', space + '/gradio_api/queue/data?session_hash=' + payload.session_hash],
  ]);
  const reopened = await new Store(store.directory).init();
  const visible = publicPaper(reopened.paper(paper.id), false);
  assert.deepEqual(visible.impact, body.impact);
  assert.equal(visible.impactCache, undefined);
  paper.tags = [];
  paper.title = 'Learning with Synthetic Data';
  assert.deepEqual((await post()).body, { impact: body.impact, cached: true });
  assert.equal(calls.length, 3);
  paper.abstract += ' more';
  assert.equal(publicPaper(paper).impact, undefined);
  assert.equal((await post(consent(source))).status, 409);
  assert.equal(calls.length, 3);
  assert.equal((await post()).body.cached, false);
  paper.title += ' Updated';
  assert.equal(publicPaper(paper).impact, undefined);
});

test('invalid consent, overrides, excerpts, unsuitable and stale papers never invoke the provider', async t => {
  const { post, paper, calls } = await fixture(t);
  for (const data of [{}, { consent: true }, { ...consent(paper), consent: 'true' }, { ...consent(paper), title: 'Override' },
    '{"consent":false,"consent":true,"revision":"' + consent(paper).revision + '"}']) {
    assert.equal((await post(data)).status, 400);
  }
  assert.equal((await post(consent(paper), '/api/papers/missing/impact')).status, 404);
  for (const [reason, patch] of [
    ['excerpt', { abstractIsExcerpt: true }], ['excerpt', { abstractIsExcerpt: undefined }],
    ['abstract', { abstract: '' }], ['abstract', { abstract: 'small '.repeat(49) }],
    ['title', { title: 'Short name' }], ['language', { title: '这是一篇中文论文' }],
    ['length', { abstract: 'long '.repeat(1700) }],
  ]) {
    Object.assign(paper, source, patch);
    assert.equal(impactFields(paper).impactUnavailable, reason);
    assert.equal((await post()).status, 422);
  }
  assert.equal(calls.length, 0);
});

test('concurrent readers share a prediction; only the last disconnect cancels it', async t => {
  const wait = Promise.withResolvers();
  const { app, paper, calls } = await fixture(t, async () => { await wait.promise; return reply(); });
  const start = () => call(app, url, consent(paper));
  const a = start(), b = start();
  await tick();
  assert.equal(calls.length, 3);
  a.close();
  assert.equal(calls[0].signal.aborted, false);
  b.close();
  assert.ok(calls[0].signal.aborted);
  assert.equal((await a.result).status, 499);
  assert.equal((await b.result).status, 499);
  assert.equal(paper.impactCache, undefined);
  const c = start(), d = start();
  await tick();
  wait.resolve();
  assert.equal((await c.result).status, 200);
  assert.deepEqual(await c.result, await d.result);
  assert.equal(calls.length, 6);
});

test('stale predictions and failed saves leave no visible cache, and a retry succeeds', async t => {
  const wait = Promise.withResolvers();
  const { paper, store, post } = await fixture(t, async () => { await wait.promise; return reply(); });
  const inFlight = post();
  await tick();
  paper.title += ' Edited';
  wait.resolve();
  assert.equal((await inFlight).status, 409);
  assert.equal(paper.impactCache, undefined);
  const save = store.save;
  store.save = async () => { throw new Error('PRIVATE'); };
  const failure = await post();
  assert.equal(failure.status, 500);
  assert.doesNotMatch(failure.body.error, /PRIVATE/);
  assert.equal(paper.impactCache, undefined);
  store.save = save;
  assert.equal((await post()).status, 200);
  paper.impactCache.score = null;
  paper.impact = { score: 1 };
  assert.equal(publicPaper(paper).impact, undefined);
});

test('upstream errors are safe, uncached and retryable', async t => {
  const replies = [
    new Response('PRIVATE', { status: 429 }),
    completed(false, { error: 'ZeroGPU quota exceeded PRIVATE' }),
    completed(false, { error: 'PRIVATE' }), reply(),
  ];
  const { post, paper } = await fixture(t, () => replies.shift());
  for (const status of [429, 429, 502]) {
    const result = await post();
    assert.equal(result.status, status);
    assert.doesNotMatch(result.body.error, /PRIVATE/);
    assert.equal(paper.impactCache, undefined);
  }
  assert.equal((await post()).status, 200);
});

test('only known arXiv results can be scored, held in memory until a matching import', async t => {
  const download = async address => {
    if (!address.startsWith('https://export.arxiv.org/api/query')) throw new Error('No test PDF');
    const feed = '<feed><entry><id>https://arxiv.org/abs/9999.99999v1</id><title>Synthetic Test Paper</title>' +
      '<summary>' + source.abstract + '</summary></entry></feed>';
    return { buffer: Buffer.from(feed) };
  };
  const { app, calls, post, store } = await fixture(t, reply, download);
  const search = async () => (await call(app, '/api/search?source=arxiv&q=synthetic').result).body.papers[0];
  const paper = await search();
  const path = '/api/papers/' + encodeURIComponent(paper.id) + '/impact';
  assert.equal((await post(consent(source), path)).status, 404);
  assert.equal(calls.length, 0);
  const oldSave = store.save;
  store.save = async () => assert.fail('Remote predictions must not touch the store');
  const prediction = await post(consent(paper), path);
  assert.equal(prediction.status, 200);
  assert.equal(prediction.body.cached, false);
  const repeated = await search();
  assert.equal(repeated.impactCache, undefined);
  assert.deepEqual(repeated.impact, prediction.body.impact);
  assert.equal((await post(consent(paper), path)).body.cached, true);
  assert.equal(calls.length, 3);
  store.save = oldSave;
  const imported = await post({ url: paper.url }, '/api/import');
  assert.equal(imported.status, 201);
  assert.deepEqual(imported.body.paper.impact, repeated.impact);
  assert.equal(imported.body.paper.impactCache, undefined);
  assert.equal(calls.length, 3);
});

test('two active predictions cap new jobs, and deletion discards a pending prediction', async t => {
  const wait = Promise.withResolvers();
  const { store, post, paper, calls } = await fixture(t, async () => { await wait.promise; return reply(); });
  store.data.papers.push({ ...source, id: 'two' }, { ...source, id: 'three' });
  const first = post(), second = post(consent(source), '/api/papers/two/impact');
  await tick();
  const third = await post(consent(source), '/api/papers/three/impact');
  store.data.papers = store.data.papers.filter(p => p.id !== paper.id);
  wait.resolve();
  assert.equal(third.status, 429);
  assert.equal((await first).status, 409);
  assert.equal(paper.impactCache, undefined);
  assert.equal((await second).status, 200);
  assert.equal(calls.length, 6);
});

test('switching NAIP service invalidates previous consent and hides old scores', async t => {
  const before = process.env.PAPER_WORKBENCH_NAIP_API_URL;
  t.after(() => {
    if (before === undefined) delete process.env.PAPER_WORKBENCH_NAIP_API_URL;
    else process.env.PAPER_WORKBENCH_NAIP_API_URL = before;
  });
  const {paper,post,calls} = await fixture(t);
  const reviewed = consent(paper);
  assert.equal((await post(reviewed)).status,200);
  process.env.PAPER_WORKBENCH_NAIP_API_URL = 'https://api.example.test/v1/impact';
  const changed = publicPaper(paper);
  assert.equal(changed.impactOrigin,'https://api.example.test');
  assert.equal(changed.impact,undefined);
  assert.notEqual(changed.impactRevision,reviewed.revision);
  assert.equal((await post(reviewed)).status,409);
  process.env.PAPER_WORKBENCH_NAIP_API_URL = 'invalid';
  assert.equal(publicPaper(paper).impactUnavailable,'configuration');
  assert.equal((await post()).status,503);
  assert.equal(calls.length,3);
});
