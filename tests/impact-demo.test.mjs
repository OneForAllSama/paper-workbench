import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createApp } from '../server/index.mjs';

const path = '/api/impact-demo';
const input = { title:'Synthetic Tests for Retrieval', abstract:'Synthetic claims about document retrieval. '.repeat(11).trim() };
const review = { novelty:8, evidence:5, reach:3, reason:'摘要提出可检验的方法，但缺少基线结果。' };
const completion = content => Response.json({ choices:[{message:{content}}] });
const endpoint = 'https://naip.example.test/v1/impact';

// Exercise Express routing, JSON parsing and error handling without opening a port.
function call(app, path, data, headers = {}) {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  req.url = path;
  req.headers = { host: 'localhost', ...headers };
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

async function fixture(t, reply) {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-impact-demo-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  for (const key of ['PAPER_WORKBENCH_NAIP_API_URL','PAPER_WORKBENCH_NAIP_API_KEY','PAPER_WORKBENCH_NAIP_TOKEN']) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    delete process.env[key];
  }
  const calls = [];
  const app = await createApp({ dataDir:dir, fetchImpl:async (url, init) => {
    calls.push({url, ...init});
    return reply(url, init);
  }});
  const get = async id => (await call(app, path).result).body.providers.find(p => p.id === id);
  const body = async provider => ({ ...input, provider, revision:(await get(provider)).revision, consent:true });
  const post = data => call(app, path, data).result;
  return { app, dir, calls, get, post, body, settings:app.locals.store.data.settings };
}

test('local review needs no credential, network request or store write', async t => {
  const { app, get, dir, calls, post } = await fixture(t);
  assert.equal((await get('local')).origin, '');
  assert.equal((await get('llm')).available, false);
  const db = app.locals.store.db;
  const writes = () => db.prepare('SELECT total_changes() AS count').get().count;
  const before = writes();
  const { status, body } = await post({provider:'local', title:'文档检索', abstract:'提出一种方法，用实验对比基线，准确率 90%。'});
  assert.equal(status, 200);
  assert.equal(body.score, 0.8);
  assert.match(body.reason, /4\/5/);
  assert.equal(body.rawScore, undefined);
  assert.equal(writes(), before);
  process.env.PAPER_WORKBENCH_NAIP_API_URL = 'http://bad.example.test/v1/impact';
  assert.equal((await get('naip')).available, false);
  assert.equal(await get('quality'), undefined);
  assert.deepEqual(calls, []);
});

test('invalid fields, missing consent, stale destinations and unsuitable NAIP data fail before transmission', async t => {
  const { body, calls, settings, post } = await fixture(t);
  const sample = await body('naip');
  for (const changes of [
    {consent:false}, {consent:'true'}, {revision:undefined}, {title:''}, {abstract:null},
    {title:'a\u0000b'}, {abstract:'a'.repeat(8000)}, {provider:'unrecognized'}, {apiKey:'PRIVATE'},
  ]) assert.equal((await post({ ...sample, ...changes })).status, 400);
  assert.equal((await post(JSON.stringify(sample).replace('{', '{"consent":false,'))).status, 400);
  for (const changes of [{title:'Two words'}, {abstract:'Too short'}, {title:'仅供测试的论文标题'}])
    assert.equal((await post({ ...sample, ...changes })).status, 422);
  assert.equal((await post(await body('llm'))).status, 503);
  process.env.PAPER_WORKBENCH_NAIP_API_URL = endpoint;
  assert.equal((await post(sample)).status, 409);
  settings.apiKey = 'PRIVATE';
  const selected = await body('llm');
  settings.model = 'different-model';
  assert.equal((await post(selected)).status, 409);
  assert.equal((await post({ ...selected, consent:false })).status, 400);
  assert.deepEqual(calls, []);
});

test('NAIP uses its own endpoint and key and never falls back on errors', async t => {
  let ok = true;
  const { body, get, calls, post, settings } = await fixture(t, () => ok
    ? Response.json({model:'ssocean/NAIP', score:0.57, rawScore:0.08})
    : new Response('PRIVATE error body', {status:429}));
  process.env.PAPER_WORKBENCH_NAIP_API_URL = endpoint;
  process.env.PAPER_WORKBENCH_NAIP_API_KEY = 'PRIVATE_NAIP';
  settings.apiKey = 'PRIVATE_MODEL';
  assert.equal((await get('naip')).origin, 'https://naip.example.test');
  assert.equal(await get('quality'), undefined);
  const payload = await body('naip');
  const {status, body: result} = await post(payload);
  assert.equal(status, 200);
  assert.equal(result.score, 0.57);
  assert.equal(result.rawScore, 0.08);
  assert.match(result.reason, /NAIP/);
  assert.deepEqual(JSON.parse(calls[0].body), {model:'ssocean/NAIP', ...input});
  assert.equal(calls[0].headers.Authorization, 'Bearer PRIVATE_NAIP');
  ok = false;
  const failure = await post(payload);
  assert.equal(failure.status, 429);
  assert.doesNotMatch(JSON.stringify(failure), /PRIVATE/);
  assert.deepEqual(calls.map(c => c.url), [endpoint, endpoint]);
});

test('quality is an independent opt-in Space v2.1 call with different consent from v1', async t => {
  const { body, get, calls, post } = await fixture(t, (url, init) => {
    if (url.endsWith('/config')) return Response.json({dependencies:[{api_name:'predict', id:7}]});
    if (init.method === 'POST') return Response.json({event_id:'synthetic'});
    return new Response('data: ' + JSON.stringify({
      msg:'process_completed', event_id:'synthetic', success:true,
      output:{data:[{data:[['Final Score',0.66],['Raw Score',0.45]]}]},
    }) + '\n\n');
  });
  const quality = await body('quality');
  assert.equal((await get('quality')).origin, (await get('naip')).origin);
  assert.equal((await post({...quality, provider:'naip'})).status, 409);
  assert.equal((await post({...quality, title:'Too short'})).status, 422);
  assert.equal((await post({...quality, consent:false})).status, 400);
  assert.deepEqual(calls, []);
  const response = await post(quality);
  assert.equal(response.status, 200);
  assert.equal(response.body.score, 0.66);
  assert.match(response.body.reason, /摘要质量/);
  assert.doesNotMatch(response.body.reason, /影响力/);
  assert.deepEqual(JSON.parse(calls[1].body).data, [input.title, input.abstract, 'v2.1']);
});

test('active model computes weighted reading priority and stores no paper input', async t => {
  const { app, dir, settings, body, calls, post, get } = await fixture(t, () => completion(JSON.stringify(review)));
  Object.assign(settings, {baseUrl:'https://llm.example.test/PRIVATE/v1', apiKey:'PRIVATE_KEY', model:'synthetic-1'});
  const listed = (await call(app, path).result).body;
  assert.doesNotMatch(JSON.stringify(listed), /PRIVATE/);
  assert.equal((await get('llm')).origin, 'https://llm.example.test');
  const selected = await body('llm');
  const response = await post(selected);
  assert.deepEqual(response, {status:200, body:{score:0.58, reason:review.reason}});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, settings.baseUrl + '/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer PRIVATE_KEY');
  assert.equal(calls[0].redirect, 'error');
  const {model, messages} = JSON.parse(calls[0].body);
  assert.equal(model, 'synthetic-1');
  assert.deepEqual(JSON.parse(messages[1].content), input);
  const db = app.locals.store.db;
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  assert.ok(tables.some(row => row.name === 'papers'));
  for (const { name } of tables) {
    const rows = db.prepare('SELECT * FROM "' + name.replaceAll('"','""') + '"').all();
    assert.doesNotMatch(JSON.stringify(rows), /Synthetic|PRIVATE/);
  }
  assert.doesNotMatch(await readFile(join(dir, 'api-usage.jsonl'), 'utf8'), /Synthetic|PRIVATE/);
  settings.baseUrl = 'https://llm.example.test/new/v1';
  assert.equal((await post(selected)).status, 409);
  assert.equal(calls.length, 1);
});

test('malformed model output is rejected without echoing it or using another provider', async t => {
  let text;
  const { body, settings, calls, post } = await fixture(t, () => completion(text));
  settings.baseUrl = 'http://127.0.0.1:8787/v1';
  const payload = await body('llm');
  const invalid = [
    'PRIVATE', JSON.stringify(review).replace('{', '{"reach":8,'),
    ...[{novelty:11}, {evidence:-1}, {reach:0.5}, {reach:'1'}, {reason:'PRIVATE'}, {extra:'PRIVATE'}]
      .map(changes => JSON.stringify({...review, ...changes})),
  ];
  for (text of invalid) {
    const result = await post(payload);
    assert.equal(result.status, 502);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
  assert.equal(calls.length, invalid.length);
});

test('disconnect aborts the active request and cross-site calls never start inference', async t => {
  const { app, body, calls } = await fixture(t, (_, {signal}) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {once:true})));
  process.env.PAPER_WORKBENCH_NAIP_API_URL = endpoint;
  const headers = {'sec-fetch-site':'cross-site', 'sec-fetch-mode':'navigate', 'sec-fetch-dest':'document'};
  const payload = await body('naip');
  for (const url of [path, '/impact-demo/data', '/impact-demo', '/impact-demo/app.js'])
    assert.equal((await call(app, url, undefined, headers).result).status, 403);
  assert.equal((await call(app, path, payload, headers).result).status, 403);
  assert.deepEqual(calls, []);
  const pending = call(app, path, payload);
  await tick();
  assert.equal(calls[0].signal.aborted, false);
  pending.close();
  await tick();
  assert.equal(calls[0].signal.aborted, true);
});
