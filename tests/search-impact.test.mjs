import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { createApp } from '../server/index.mjs';
import { ApiError } from '../server/network.mjs';
import { searchScoreCache } from '../server/search-score-cache.mjs';
import { createWorkspaceBackup } from '../server/workspace-backup.mjs';

// Exercise Express routing, JSON validation and serialization without a listener.
async function request(app, method, url, body, expected = 200, signal) {
  const chunks = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _, done) { chunks.push(chunk); done(); },
  });
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost' };
  if (body) {
    const data = Buffer.from(JSON.stringify(body));
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(data.length);
    req.push(data);
  }
  req.complete = true;
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  signal?.addEventListener('abort', () => res.emit('close'), { once: true });
  try {
    const finished = once(res, 'finish');
    app(req, res);
    await finished;
    const message = Buffer.concat(chunks).toString();
    assert.equal(res.statusCode, expected, `${method} ${url}: ${message}`);
    return JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4));
  } finally {
    socket.destroy();
  }
}

const title = 'Remembering evidence in long documents';
const abstract = [
  'We study how well memory networks recover evidence from long documents.',
  'Our evaluation varies the distance between a question and its supporting passage.',
  'We compare a sliding window with recurrent attention on a synthetic collection.',
  'Both methods have similar performance on short inputs, but differ on examples',
  'that require information from the beginning of a document.',
].join(' ');
const search = '/api/search?q=memory&source=arxiv';
const route = id => `/api/papers/${encodeURIComponent(id)}/impact`;
const consent = paper => ({ consent: true, revision: paper.impactRevision });

async function fixture(t, importAbstract = abstract, override) {
  const previous = process.env.PAPER_WORKBENCH_NAIP_API_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.PAPER_WORKBENCH_NAIP_API_URL;
    else process.env.PAPER_WORKBENCH_NAIP_API_URL = previous;
  });
  delete process.env.PAPER_WORKBENCH_NAIP_API_URL;
  const dataDir = await mkdtemp(join(tmpdir(), 'paper-search-impact-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const calls = [];
  const download = async url => {
    if (url.startsWith('https://arxiv.org/pdf/')) throw new Error('PDF unavailable in fixture');
    assert.ok(url.startsWith('https://export.arxiv.org/api/query?'));
    const summary = new URL(url).searchParams.has('id_list') ? importAbstract : abstract;
    // Legacy arXiv identifiers include a slash. The route must accept it encoded.
    const feed = `<feed><entry><id>https://arxiv.org/abs/hep-th/9901001</id>
      <title>${title}</title><author><name>Example Author</name></author>
      <summary>${summary}</summary></entry></feed>`;
    return { buffer: Buffer.from(feed) };
  };
  const fetchImpl = async (address, { method, body }) => {
    const { pathname } = new URL(address);
    if (pathname === '/config') {
      calls.push(pathname);
      return Response.json({ dependencies: [{ id: 2, api_name: 'predict' }] });
    }
    if (method === 'POST') {
      const { data, fn_index } = JSON.parse(body);
      calls.push({ data, fn_index });
      return Response.json({ event_id: 'job1' });
    }
    calls.push(pathname);
    const result = {
      msg: 'process_completed', event_id: 'job1', success: true,
      output: { data: [{ data: [['Raw Score', -0.8], ['Final Score', 0.36]] }] },
    };
    return new Response(`data: ${JSON.stringify(result)}\n\n`);
  };
  const app = await createApp({ dataDir, download, fetchImpl:override || fetchImpl });
  const { papers: [paper] } = await request(app, 'GET', search);
  assert.equal(paper.remote, true);
  assert.equal(paper.searchScoreId, paper.id);
  assert.match(paper.impactRevision, /^[a-f0-9]{64}$/);
  assert.equal(paper.impact, undefined);
  assert.deepEqual(calls, []);
  return { app, calls, paper, dataDir, download, fetchImpl };
}

test('search impact is opt-in, stays outside the library and follows matching metadata on import', async t => {
  const { app, calls, paper } = await fixture(t);
  await request(app, 'POST', route('arxiv:2601.00001'), consent(paper), 404);
  await request(app, 'POST', route(paper.id), { revision: paper.impactRevision }, 400);
  assert.deepEqual(calls, []);

  const { impact, cached } = await request(app, 'POST', route(paper.id), consent(paper));
  assert.equal(cached, false);
  assert.equal(impact.model, 'ssocean/NAIP');
  assert.equal(impact.score, 0.36);
  assert.equal(impact.rawScore, -0.8);
  assert.ok(Number.isFinite(Date.parse(impact.createdAt)));
  assert.deepEqual((await request(app, 'GET', '/api/papers')).papers, []);
  const { papers: [again] } = await request(app, 'GET', search);
  assert.deepEqual(again.impact, impact);
  assert.equal(again.impactCache, undefined);
  assert.deepEqual(await request(app, 'POST', route(again.id), consent(again)), { impact, cached: true });
  // A different query returns a fresh arXiv record for the same paper.
  const fresh = await request(app, 'GET', '/api/search?q=documents&source=arxiv');
  assert.deepEqual(fresh.papers[0].impact, impact);

  const { paper: local } = await request(app, 'POST', '/api/import', { url: paper.url }, 201);
  assert.notEqual(local.id, paper.id);
  assert.equal(local.impactRevision, paper.impactRevision);
  assert.deepEqual(local.impact, impact);
  assert.deepEqual(await request(app, 'POST', route(local.id), consent(local)), { impact, cached: true });
  const combined = await request(app, 'GET', '/api/search?q=memory&source=all');
  assert.deepEqual(combined.papers.map(p => p.id), [local.id]);
  assert.deepEqual(combined.papers[0].impact, impact);
  assert.equal(combined.papers[0].searchScoreId, paper.id);
  const library = await request(app, 'GET', '/api/search?q=memory&source=local');
  assert.equal(library.papers[0].searchScoreId, undefined);
  assert.deepEqual(library.scoring, combined.scoring);
  const { paper: edited } = await request(app, 'PATCH', `/api/papers/${local.id}`, {
    title: 'New evidence from a different experiment',
  });
  assert.notEqual(edited.impactRevision, local.impactRevision);
  assert.equal(edited.impact, undefined);
  await request(app, 'POST', route(local.id), consent(local), 409);
  assert.deepEqual(calls, ['/config', { data: [title, abstract, 'v1'], fn_index: 2 }, '/gradio_api/queue/data']);
});

test('an updated abstract on import cannot inherit a prediction just by matching the arXiv ID', async t => {
  const { app, calls, paper } = await fixture(t, abstract + ' Here we also evaluate longer sequences.');
  await request(app, 'POST', route(paper.id), consent(paper));
  const { paper: local } = await request(app, 'POST', '/api/import', { url: paper.url }, 201);
  assert.equal(local.arxivId, paper.arxivId);
  assert.notEqual(local.impactRevision, paper.impactRevision);
  assert.equal(local.impact, undefined);
  const combined = await request(app, 'GET', '/api/search?q=memory&source=all');
  assert.equal(combined.papers.length, 1);
  assert.equal(combined.papers[0].searchScoreId, undefined);
  await request(app, 'POST', route(local.id), consent(paper), 409);
  assert.deepEqual(calls, ['/config', { data: [title, abstract, 'v1'], fn_index: 2 }, '/gradio_api/queue/data']);
});

const scorePath = '/api/search/score';
const scoreRequest = (paper, version = 'v2.1') => ({ id:paper.searchScoreId, revision:paper.impactRevision, version });

test('automatic scoring uses only retrieved arXiv data and keeps quality and v1 impact separate', async t => {
  const {app, calls, paper} = await fixture(t);
  const empty = await request(app, 'GET', '/api/search?q=');
  assert.deepEqual(empty.scoring, {
    versions:['v2.1','v1'], origin:'https://ssocean-newborn-article-impact-predict.hf.space',
  });
  const quality = scoreRequest(paper);
  for (const changes of [{id:'local'}, {abstract:'PRIVATE'}, {revision:null}, {version:'v2'}, {version:undefined}])
    await request(app, 'POST', scorePath, {...quality, ...changes}, 400);
  await request(app, 'POST', scorePath, {...quality, id:'arxiv:2601.00001'}, 404);
  await request(app, 'POST', scorePath, {...quality, revision:'a'.repeat(64)}, 404);
  assert.deepEqual(calls, []);
  const result = await request(app, 'POST', scorePath, quality);
  assert.deepEqual(result, {score:0.36, rawScore:-0.8, version:'v2.1', cached:false});
  const fresh = await request(app, 'GET', '/api/search?q=documents&source=arxiv');
  assert.equal(fresh.papers[0].impact, undefined);
  assert.deepEqual(await request(app, 'POST', scorePath, scoreRequest(fresh.papers[0])), {...result, cached:true});
  assert.deepEqual(calls, ['/config', {data:[title, abstract, 'v2.1'], fn_index:2}, '/gradio_api/queue/data']);
  const v1 = scoreRequest(paper, 'v1');
  assert.deepEqual(await request(app, 'POST', scorePath, v1), {...result, version:'v1'});
  assert.equal((await request(app, 'POST', route(paper.id), consent(paper))).cached, true);
  assert.equal((await request(app, 'POST', scorePath, quality)).cached, true);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[4].data, [title, abstract, 'v1']);
  assert.deepEqual((await request(app, 'GET', '/api/papers')).papers, []);
});

test('automatic scoring cannot use local metadata even if the library ID collides with a search ID', async t => {
  const {app, calls, paper} = await fixture(t);
  const local = {id:paper.id, source:'arxiv', title:'PRIVATE paper stored here', abstract, authors:[], tags:[], searchScoreId:paper.id};
  app.locals.store.data.papers.push(local);
  const [saved] = (await request(app, 'GET', '/api/search?q=PRIVATE&source=local')).papers;
  assert.equal(saved.searchScoreId, undefined);
  await request(app, 'POST', scorePath, {...scoreRequest(paper), revision:saved.impactRevision}, 404);
  await request(app, 'POST', scorePath, scoreRequest(paper, 'v1'));
  assert.deepEqual(calls[1].data, [title, abstract, 'v1']);
  assert.equal(local.impactCache, undefined);
});

test('only v1 can use a configured endpoint and errors never fall back to the public Space', async t => {
  const seen = [];
  const {app, paper} = await fixture(t, abstract, async (url, init) => {
    seen.push({url, data:JSON.parse(init.body)});
    return seen.length === 1 ? new Response('PRIVATE', {status:429}) :
      Response.json({model:'ssocean/NAIP', score:0.22, rawScore:-1.59});
  });
  const endpoint = 'https://naip.example.test/v1/impact';
  process.env.PAPER_WORKBENCH_NAIP_API_URL = endpoint;
  await request(app, 'POST', scorePath, scoreRequest(paper, 'v1'), 409);
  const {papers:[next], scoring} = await request(app, 'GET', search);
  assert.deepEqual(scoring, {versions:['v1'], origin:'https://naip.example.test'});
  await request(app, 'POST', scorePath, scoreRequest(next), 422);
  const v1 = scoreRequest(next, 'v1');
  const failure = await request(app, 'POST', scorePath, v1, 429);
  assert.doesNotMatch(failure.error, /PRIVATE/);
  assert.deepEqual(await request(app, 'POST', scorePath, v1), {score:0.22, rawScore:-1.59, version:'v1', cached:false});
  process.env.PAPER_WORKBENCH_NAIP_API_URL = 'invalid';
  const invalid = await request(app, 'GET', search);
  assert.deepEqual(invalid.scoring, {versions:[], origin:''});
  await request(app, 'POST', scorePath, scoreRequest(invalid.papers[0], 'v1'), 503);
  assert.deepEqual(seen, Array(2).fill({url:endpoint, data:{model:'ssocean/NAIP', title, abstract}}));
});

test('automatic jobs share v1 with manual requests, isolate versions and cancel on final disconnect', async t => {
  const signals = [];
  const {app, paper} = await fixture(t, abstract, (_, {signal}) => new Promise((_, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), {once:true});
  }));
  const start = (path, data) => {
    const controller = new AbortController();
    return {cancel:() => controller.abort(), done:request(app, 'POST', path, data, 499, controller.signal)};
  };
  const a = start(scorePath, scoreRequest(paper, 'v1'));
  const b = start(route(paper.id), consent(paper));
  const c = start(scorePath, scoreRequest(paper));
  const d = start(scorePath, scoreRequest(paper));
  await tick();
  assert.equal(signals.length, 2);
  app.locals.store.data.papers.push({...paper, id:'local', remote:false});
  await request(app, 'POST', route('local'), consent(paper), 429);
  a.cancel();
  c.cancel();
  assert.ok(signals.every(s => !s.aborted));
  b.cancel();
  d.cancel();
  assert.ok(signals.every(s => s.aborted));
  await Promise.all([a.done, b.done, c.done, d.done]);
});

test('an arXiv refresh failure reuses only recent results for the exact query, with a warning', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'paper-recent-search-'));
  t.after(() => rm(dataDir, {recursive:true,force:true}));
  let available=true;
  const app=await createApp({dataDir,download:async()=>{
    if(!available)throw new ApiError('Unable to retrieve arXiv metadata.',502);
    return {buffer:Buffer.from(`<feed><entry><id>https://arxiv.org/abs/2601.00001</id>
      <title>${title}</title><summary>${abstract}</summary></entry></feed>`)};
  }});
  const first = await request(app,'GET',search);
  assert.equal(first.papers.length,1);
  available=false;
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now+61000);
  const cached=await request(app,'GET',search);
  assert.deepEqual(cached.papers,first.papers);
  assert.match(cached.warnings[0],/cached/);
  const other=await request(app,'GET','/api/search?q=other&source=all');
  assert.deepEqual(other.papers,[]);
  clock.mock.mockImplementation(()=>now+86401000);
  await request(app,'GET',search,undefined,502);
});

test('public scores survive restart but require a current selection and matching version, target and metadata', async t => {
  const { app, dataDir, download, fetchImpl, calls, paper } = await fixture(t);
  const quality = await request(app, 'POST', scorePath, scoreRequest(paper));
  const reopened = await createApp({dataDir, download, fetchImpl});
  // A persisted score does not make a paper ID valid without a fresh search.
  await request(reopened, 'POST', scorePath, scoreRequest(paper), 404);
  const { papers:[next] } = await request(reopened, 'GET', '/api/search?q=synthetic-query&source=arxiv');
  assert.deepEqual(next.searchScores, {'v2.1': {score:quality.score,rawScore:quality.rawScore}});
  assert.deepEqual(await request(reopened, 'POST', scorePath, scoreRequest(next)), {...quality, cached:true});
  assert.equal(calls.length, 3);
  const v1 = await request(reopened, 'POST', scorePath, scoreRequest(next,'v1'));
  assert.equal(v1.cached, false);
  assert.equal(calls.length, 6);

  const offline = [];
  const unavailable = async url => { offline.push(url); return new Response(null, {status:429}); };
  const again = await createApp({dataDir, download, fetchImpl:unavailable});
  const { papers:[same] } = await request(again, 'GET', search);
  assert.deepEqual(await request(again, 'POST', scorePath, scoreRequest(same,'v1')), {...v1, cached:true});
  assert.equal((await request(again, 'POST', route(same.id), consent(same))).cached, true);
  assert.deepEqual(offline, []);
  const { paper:imported } = await request(again,'POST','/api/import',{url:same.url},201);
  assert.equal(imported.impact.score,v1.score);
  const backup = await createWorkspaceBackup(again.locals.store);
  assert.doesNotMatch(gunzipSync(backup.buffer).toString(), /search-scores|impactCache|rawScore|impactRevision/);

  const changed = await createApp({ dataDir, fetchImpl:unavailable, download:async url => {
    const result = await download(url);
    return {buffer:Buffer.from(result.buffer.toString().replace(title, title + ' Revised'))};
  }});
  // A fresh query forces a new upstream record instead of the one-minute cache.
  const [edited] = (await request(changed, 'GET', '/api/search?q=revised&source=arxiv')).papers;
  assert.notEqual(edited.impactRevision, same.impactRevision);
  await request(changed, 'POST', scorePath, scoreRequest(edited), 429);
  assert.equal(offline.length, 1);
  process.env.PAPER_WORKBENCH_NAIP_API_URL = 'https://different.example.test/v1/impact';
  const [privateTarget] = (await request(again, 'GET', search)).papers;
  await request(again, 'POST', scorePath, scoreRequest(privateTarget,'v1'), 429);
  assert.equal(offline[1], process.env.PAPER_WORKBENCH_NAIP_API_URL);
  const file = join(dataDir, 'search-scores.sqlite');
  const raw = await readFile(file);
  for (const text of [title, abstract, 'synthetic-query', paper.id, 'hf.space', 'different.example.test'])
    assert.equal(raw.includes(text), false);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
});

test('cache retains only the most recent valid scores and can be read from a second process', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paper-search-score-cache-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const cache = searchScoreCache(dir, 2);
  const [a,b,c,d] = ['a','b','c','d'].map(x => x.repeat(64));
  const row = {score:0, rawScore:-1, createdAt:new Date().toISOString()};
  cache.put(a, row);
  cache.put(b, row);
  cache.put(c, {...row, score:1});
  cache.put(d, {...row, score:2});
  assert.equal(cache.get(a), undefined);
  assert.deepEqual(cache.get(b), row);
  assert.equal(cache.get(c).score, 1);
  assert.equal(cache.get(d), undefined);
  const module = new URL('../server/search-score-cache.mjs', import.meta.url).href;
  const script = 'import {searchScoreCache} from ' + JSON.stringify(module) +
    '; console.log(JSON.stringify(searchScoreCache(process.argv[1]).get(process.argv[2])))';
  const child = execFileSync(process.execPath, ['--input-type=module','-e',script,dir,b], {encoding:'utf8'});
  assert.deepEqual(JSON.parse(child),row);
});

test('invalid cache files cannot prevent a fresh public prediction or its in-memory reuse', async t => {
  const {app, calls, dataDir, paper} = await fixture(t);
  await writeFile(join(dataDir, 'search-scores.sqlite'), 'corrupt cache');
  const first = await request(app,'POST',scorePath,scoreRequest(paper));
  assert.equal(first.cached,false);
  assert.deepEqual(await request(app,'POST',scorePath,scoreRequest(paper)), {...first,cached:true});
  assert.equal(calls.length,3);
});
