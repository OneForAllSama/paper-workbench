import assert from 'node:assert/strict';
import test from 'node:test';
import { impactTarget, predictImpact } from '../server/naip.mjs';

const origin = 'https://ssocean-newborn-article-impact-predict.hf.space';
const paper = { title: 'PRIVATE_TITLE', abstract: 'PRIVATE_ABSTRACT', extra: 'PRIVATE_NOTES' };
const config = () => Response.json({dependencies:[{api_name:'example',id:0},{api_name:'predict',id:7}]});
const queued = () => Response.json({ event_id: 'abc-123' });
const scores = (raw = -0.8, final = 0.36) => [{
  headers: ['Type', 'Score'], data: [['Final Score', final], ['Raw Score', raw]],
}];
const frame = (data, extra = {}) => 'data: ' + JSON.stringify({
  msg:'process_completed', event_id:'abc-123', success:true, output:{data}, ...extra,
});
const complete = data => new Response(frame(data) + '\n\n');
const streamReply = response => mock(config(), queued(), response);
const mock = (...replies) => async () => replies.shift();

function fails(code, options = {}) {
  return error => {
    assert.equal(error.code, code);
    for (const [key, value] of Object.entries(options)) assert.equal(error[key], value);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /PRIVATE/);
    return true;
  };
}

test('sends only title and abstract with explicit v1, reads split CRLF frames and closes promptly', async () => {
  const calls = [];
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      const encoded = new TextEncoder().encode(
        ': ping\r\n\r\ndata: {"msg":"heartbeat"}\r\n\r\n' +
        frame(scores(4,1), {event_id:'another-job'}) + '\r\n\r\n' +
        frame(scores()).replace(',"output"', ',\r\ndata: "output"') + '\r\n\r\n'
      );
      for (const byte of encoded) controller.enqueue(Uint8Array.of(byte));
    },
    cancel() { cancelled = true; },
  });
  const fetchImpl = async (url, init) => {
    calls.push([url, init]);
    return calls.length === 1 ? config() : calls.length === 2 ? queued() : new Response(stream);
  };
  assert.deepEqual(await predictImpact(paper, { fetchImpl, timeoutMs: 1500 }), { score: 0.36, rawScore: -0.8 });
  const session = JSON.parse(calls[1][1].body).session_hash;
  assert.match(session, /^[a-f0-9-]{36}$/);
  assert.deepEqual(calls.map(([url, init]) => [url, init.method, init.redirect]), [
    [origin + '/config', 'GET', 'error'], [origin + '/gradio_api/queue/join', 'POST', 'error'],
    [origin + '/gradio_api/queue/data?session_hash=' + session, 'GET', 'error'],
  ]);
  assert.deepEqual(JSON.parse(calls[1][1].body), {
    data: [paper.title, paper.abstract, 'v1'], fn_index:7, session_hash:session,
  });
  assert.equal(calls[0][1].body, undefined);
  assert.equal(calls[2][1].body, undefined);
  assert.equal(cancelled, true);
});

test('accepts zero and saturated scores, including the final frame at EOF', async () => {
  for (const [rawScore, score] of [[0, 0], [4.2, 1]]) {
    const fetchImpl = streamReply(new Response(frame(scores(rawScore,score))));
    assert.deepEqual(await predictImpact(paper, { fetchImpl }), { score, rawScore });
  }
});

test('rejects missing, malformed and out-of-range scores and unfinished or invalid streams', async () => {
  for (const reply of [
    new Response('data: PRIVATE\n\n'), complete([]), complete([{data:[['Final Score',0.5]]}]),
    complete([{data:[['Raw Score',1]]}]), complete(scores(1, null)), complete(scores('0')),
    complete(scores(1, -0.1)), complete(scores(1, 1.1)), complete(scores(1, '0.5')),
    new Response(frame(scores(),{event_id:'other'})), new Response('data: {"msg":"close_stream"}\n\n'),
    new Response('event: heartbeat\ndata: null\n\n'), new Response(null),
  ]) {
    await assert.rejects(predictImpact(paper, { fetchImpl: streamReply(reply) }), fails('IMPACT_INVALID_RESPONSE'));
  }
});

test('missing API configuration never sends paper text, invalid queue replies never start a stream', async () => {
  for (const dependencies of [[], [{id:0,api_name:'predict_v2'}], [{id:'PRIVATE',api_name:'predict'}]]) {
    let calls = 0;
    const fetchImpl = async () => { calls++; return Response.json({dependencies}); };
    await assert.rejects(predictImpact(paper, { fetchImpl }), fails('IMPACT_INVALID_RESPONSE'));
    assert.equal(calls, 1);
  }
  for (const reply of [Response.json({}), Response.json({ event_id: '../PRIVATE' }), new Response('PRIVATE')]) {
    await assert.rejects(predictImpact(paper, { fetchImpl:mock(config(),reply) }), fails('IMPACT_INVALID_RESPONSE'));
  }
});

test('redacts HTTP, network and Gradio error details', async () => {
  for (const [fetchImpl, code, details] of [
    [mock(new Response('PRIVATE', { status: 429 })), 'IMPACT_HTTP', { status: 429 }],
    [streamReply(new Response('PRIVATE', { status: 503 })), 'IMPACT_HTTP', { status: 503 }],
    [streamReply(new Response('event: error\ndata: ["PRIVATE"]\n\n')), 'IMPACT_REMOTE'],
    [streamReply(new Response('data: {"msg":"queue_full"}\n\n')), 'IMPACT_HTTP', {status:429}],
    [streamReply(new Response('data: {"msg":"process_completed","success":false,"output":{"error":"Sign in PRIVATE"}}\n\n')), 'IMPACT_HTTP', {status:401}],
    [async () => { throw new Error('PRIVATE'); }, 'IMPACT_NETWORK'],
  ]) await assert.rejects(predictImpact(paper, { fetchImpl }), fails(code, details));
});

test('one deadline also interrupts a stalled response body', async () => {
  let active;
  const responses = streamReply(new Response(new ReadableStream()));
  const fetchImpl = async (_, { signal }) => {
    active = signal;
    return responses();
  };
  await assert.rejects(predictImpact(paper, { fetchImpl, timeoutMs: 20 }), fails('IMPACT_TIMEOUT', { name: 'TimeoutError' }));
  assert.ok(active.aborted);
});

test('cancels in-flight and pre-aborted requests without leaking the reason', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = () => { calls++; return new Promise(() => {}); };
  const run = () => predictImpact(paper, { fetchImpl, signal: controller.signal });
  const pending = run();
  controller.abort(new Error('PRIVATE'));
  const aborted = fails('IMPACT_ABORTED', { name: 'AbortError' });
  await assert.rejects(pending, aborted);
  await assert.rejects(run(), aborted);
  assert.equal(calls, 1);
});

test('optional token stays in the HF header and quota details are redacted', async t => {
  const saved = process.env.PAPER_WORKBENCH_NAIP_TOKEN;
  t.after(() => {
    if (saved === undefined) delete process.env.PAPER_WORKBENCH_NAIP_TOKEN;
    else process.env.PAPER_WORKBENCH_NAIP_TOKEN = saved;
  });
  process.env.PAPER_WORKBENCH_NAIP_TOKEN = 'PRIVATE_TOKEN';
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(url).origin, origin);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-HF-Authorization'], 'Bearer PRIVATE_TOKEN');
    assert.doesNotMatch(init.body || '', /PRIVATE_TOKEN/);
    if (url.endsWith('/config')) return config();
    return init.method === 'POST' ? queued() : new Response('event: error\ndata: "ZeroGPU quota exceeded PRIVATE"\n\n');
  };
  await assert.rejects(predictImpact(paper, {fetchImpl}), fails('IMPACT_HTTP', {status: 429}));
});

test('self-hosted v1 uses a separate credential, sends no extra text and never falls back', async t => {
  for (const name of ['PAPER_WORKBENCH_NAIP_API_URL','PAPER_WORKBENCH_NAIP_API_KEY','PAPER_WORKBENCH_NAIP_TOKEN','PAPER_WORKBENCH_NAIP_ROUTE_NAME']) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const endpoint = 'http://127.0.0.1:8765/v1/impact';
  process.env.PAPER_WORKBENCH_NAIP_API_URL = endpoint;
  process.env.PAPER_WORKBENCH_NAIP_ROUTE_NAME = 'Campus CPU · NAIP v1';
  assert.equal(impactTarget().origin, 'Campus CPU · NAIP v1 (http://127.0.0.1:8765)');
  assert.equal(impactTarget().url,endpoint);
  process.env.PAPER_WORKBENCH_NAIP_ROUTE_NAME = 'not-a-label?secret=PRIVATE';
  assert.equal(impactTarget().origin, 'http://127.0.0.1:8765');
  process.env.PAPER_WORKBENCH_NAIP_API_KEY = 'PRIVATE_LOCAL';
  process.env.PAPER_WORKBENCH_NAIP_TOKEN = 'PRIVATE_HF';
  const valid = {model:'ssocean/NAIP', score:0.55, rawScore:0};
  const calls = [];
  const predict = response => predictImpact(paper, {fetchImpl: async (url, options) => {
    calls.push([url,options]); return response;
  }});
  assert.deepEqual(await predict(Response.json(valid)), {score:0.55,rawScore:0});
  const [[url, init]] = calls;
  assert.equal(url,endpoint);
  assert.equal(init.method,'POST');
  assert.equal(init.redirect,'error');
  assert.equal(init.headers.Authorization,'Bearer PRIVATE_LOCAL');
  assert.doesNotMatch(JSON.stringify(init),/PRIVATE_HF|PRIVATE_NOTES/);
  assert.deepEqual(JSON.parse(init.body),{title:paper.title,abstract:paper.abstract,model:valid.model});
  for (const entry of [{model:'other'}, {score:1.5}, {rawScore:null}]) {
    await assert.rejects(predict(Response.json({...valid,...entry})), fails('IMPACT_INVALID_RESPONSE'));
  }
  await assert.rejects(predict(new Response('PRIVATE',{status:503})), fails('IMPACT_HTTP',{status:503}));
  assert.deepEqual(calls.map(call=>call[0]),Array(5).fill(endpoint));
  for (const invalid of ['file:///v1/impact','http://example.test/v1/impact','https://name:PRIVATE@example.test/v1/impact',
    'https://host.test/not-impact', endpoint+'?secret=PRIVATE', endpoint+'#PRIVATE']) {
    process.env.PAPER_WORKBENCH_NAIP_API_URL = invalid;
    await assert.rejects(predict(Response.json(valid)), fails('IMPACT_CONFIG'));
  }
  assert.equal(calls.length,5);
  delete process.env.PAPER_WORKBENCH_NAIP_API_URL;
  await assert.rejects(predict(new Response(null,{status:401})),fails('IMPACT_HTTP',{status:401}));
  const [space,options] = calls.at(-1);
  assert.equal(space,origin+'/config');
  assert.equal(options.headers.Authorization,undefined);
  assert.equal(options.headers['X-HF-Authorization'],'Bearer PRIVATE_HF');
});
