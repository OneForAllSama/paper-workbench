import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server/index.mjs';

const query = 'linear attention';
const search = source => '/api/search?q=' + encodeURIComponent(query) + '&source=' + source;
const endpoint = '/api/search/citations';
const arxiv = ['2401.12345v1', '2401.12346v2', '2401.12347v1'];
const xml = '<feed>' + arxiv.map(id =>
  '<entry><id>https://arxiv.org/abs/' + id + '</id><published>2024-01-02T00:00:00Z</published>' +
  '<title>Public linear attention ' + id + '</title><summary>Public abstract.</summary></entry>',
).join('') + '</feed>';

function work(number, count, doi = null) {
  return { id:'https://openalex.org/W' + number, doi, publication_date:'2024-01-02', cited_by_count:count };
}

// Out-of-order DOI matches, a genuine zero, and an unindexed third result.
const matches = [
  work(12345679, 0, 'https://doi.org/10.48550/arXiv.2401.12346'),
  work(12345678, 20, 'https://doi.org/10.48550/arXiv.2401.12345'),
];
const peers = Array.from({ length:20 }, (_, i) => work(22345678 + i, 10));

// Exercise the JSON middleware and routes without opening a listening socket.
async function request(app, url, body, expected = 200) {
  const req = new IncomingMessage(new Socket());
  req.method = body ? 'POST' : 'GET';
  req.url = url;
  req.headers = { host:'localhost' };
  if (body) {
    const data = Buffer.from(JSON.stringify(body));
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(data.length);
    req.push(data);
  }
  req.complete = true;
  req.push(null);
  const res = new ServerResponse(req);
  const data = await new Promise((resolve, reject) => {
    res.end = resolve;
    app(req, res, reject);
  });
  assert.equal(res.statusCode, expected, req.method + ' ' + url + ': ' + String(data));
  return JSON.parse(String(data));
}

async function fixture(t) {
  // Keep this test on the anonymous OpenAlex path, even on a configured host.
  for (const key of ['PAPER_WORKBENCH_S2_API_KEY', 'PAPER_WORKBENCH_OPENALEX_API_KEY']) {
    if (process.env[key] === undefined) continue;
    const value = process.env[key];
    delete process.env[key];
    t.after(() => { process.env[key] = value; });
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'search-citations-'));
  t.after(() => rm(dataDir, { recursive:true, force:true }));
  const calls = [], downloads = [];
  const download = async url => {
    downloads.push(String(url));
    return { buffer:Buffer.from(xml) };
  };
  const service = { offline:false, failPeers:false, rateLimited:false };
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    const filter = url.searchParams.get('filter');
    calls.push({ url:url.href, filter, body:options.body, headers:options.headers });
    if (service.rateLimited) return new Response(null, { status:429 });
    const lookup = filter?.startsWith('doi:');
    if (service.offline || (!lookup && service.failPeers)) throw new TypeError('offline');
    const results = lookup ? matches : peers;
    return Response.json({ meta:{ count:results.length }, results });
  };
  const open = searchOffline => createApp({ dataDir, download, fetchImpl, searchOffline });
  return { app:await open(false), open, calls, downloads, service };
}

test('citation lookup requires a cached public query and rejects caller-supplied papers', async t => {
  const { app, calls, downloads } = await fixture(t);
  await request(app, endpoint, { query }, 409);
  await request(app, search('local'));
  await request(app, endpoint, { query }, 409);
  assert.equal(downloads.length, 0);
  await request(app, search('arxiv'));
  await request(app, endpoint, { query:'different query' }, 409);
  await request(app, endpoint, { query, papers:[{ arxivId:'2401.99999v1' }] }, 400);
  await request(app, endpoint, { query, refresh:'true' }, 400);
  for (const unsafe of ['https://example.org/paper', 'private@example.org', 'topic,filter:private'])
    await request(app, endpoint, { query:unsafe }, 400);
  assert.equal(calls.length, 0);
});

test('only public search IDs and the query go to OpenAlex, even with matching local papers', async t => {
  const { app, calls, downloads } = await fixture(t);
  app.locals.store.data.papers.push({
    id:'PRIVATE_ID', arxivId:'2401.99999v1', url:'https://arxiv.org/abs/2401.99999v1',
    source:'arxiv', title:'PRIVATE_TITLE linear attention', abstract:'PRIVATE_ABSTRACT', authors:[], tags:[],
  });
  const hit = await request(app, search('all'));
  assert.ok(hit.papers.some(p => p.id === 'PRIVATE_ID'));
  assert.equal(hit.citationSource, 'OpenAlex');
  assert.equal(calls.length, 0);
  const result = await request(app, endpoint, { query });
  assert.equal(calls.length, 2);
  for (const { url, body } of calls) {
    const { origin, pathname } = new URL(url);
    assert.equal(origin + pathname, 'https://api.openalex.org/works');
    assert.ok(body == null);
  }
  const publicDois = arxiv.map(id => '10.48550/arxiv.' + id.split('v')[0]);
  assert.equal(calls[0].filter.toLowerCase(), 'doi:' + publicDois.join('|'));
  assert.match(calls[1].filter, /title_and_abstract\.search:"linear attention"/);
  assert.match(calls[1].filter, /from_publication_date:2023-07-02/);
  assert.match(calls[1].filter, /to_publication_date:2024-07-02/);
  assert.doesNotMatch(JSON.stringify({ calls, downloads, result }), /PRIVATE_|2401\.99999|Public abstract/);
});

test('observed scores preserve zero vs unknown and reuse the citation snapshot', async t => {
  const { app, calls, open, downloads } = await fixture(t);
  const first = await request(app, search('arxiv'));
  assert.equal(first.citationSource, 'OpenAlex');
  const result = await request(app, endpoint, { query });
  assert.equal(result.provider, 'OpenAlex');
  assert.equal(result.topic, query);
  assert.equal(result.complete, true);
  assert.match(result.asOf, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt)));
  const [high, zero, unknown] = arxiv.map(id => result.rows['arxiv:' + id]);
  assert.equal(high.date, '2024-01-02');
  assert.equal(high.count, 20);
  assert.equal(high.n, 20);
  assert.equal(high.mean, 10);
  assert.equal(high.score, -Math.expm1(-2));
  assert.equal(high.partial, false);
  assert.equal(high.reason, null);
  assert.equal(zero.count, 0);
  assert.equal(zero.score, 0);
  assert.equal(unknown.count, null);
  assert.equal(unknown.score, null);
  assert.equal(unknown.reason, 'unmatched');
  assert.deepEqual(await request(app, endpoint, { query }), result);
  assert.deepEqual((await request(app, search('arxiv'))).citations, result);
  const local = await request(app, search('local'));
  assert.equal(local.citations, undefined);
  assert.equal(local.citationSource, undefined);
  assert.equal(calls.length, 2);
  const offline = await open(true);
  await request(offline, endpoint, { query, refresh:true }, 503);
  assert.deepEqual((await request(offline, search('arxiv'))).citations, result);
  assert.equal(calls.length, 2);
  assert.equal(downloads.length, 1);
});

test('a failed cohort request preserves verified counts and withholds normalized scores', async t => {
  const { app, service } = await fixture(t);
  await request(app, search('arxiv'));
  service.failPeers = true;
  const result = await request(app, endpoint, { query });
  assert.equal(result.complete, false);
  const [high, zero] = arxiv.map(id => result.rows['arxiv:' + id]);
  assert.equal(high.count, 20);
  assert.equal(zero.count, 0);
  assert.equal(high.score, null);
  assert.equal(high.reason, 'incomplete');
  assert.equal(zero.score, null);
  service.failPeers = false;
  const retried = await request(app, endpoint, { query, refresh:true });
  assert.equal(retried.complete, true);
  assert.equal(retried.rows['arxiv:' + arxiv[0]].score, -Math.expm1(-2));
});

test('a failed live refresh does not overwrite known citations or break paper search', async t => {
  const { app, service, calls } = await fixture(t);
  await request(app, search('arxiv'));
  const snapshot = await request(app, endpoint, { query });
  service.offline = true;
  await request(app, endpoint, { query, refresh:true }, 503);
  assert.ok(calls.length > 2);
  const hit = await request(app, search('arxiv'));
  assert.equal(hit.papers.length, arxiv.length);
  assert.deepEqual(hit.citations, snapshot);
});

test('parallel lookups share one request and a rate limit prevents repeated refresh attempts', async t => {
  const { app, calls, service } = await fixture(t);
  await request(app, search('arxiv'));
  const [first, second] = await Promise.all([
    request(app, endpoint, { query }),
    request(app, endpoint, { query }),
  ]);
  assert.deepEqual(first, second);
  assert.equal(calls.length, 2);
  service.rateLimited = true;
  await request(app, endpoint, { query, refresh:true }, 429);
  await request(app, endpoint, { query, refresh:true }, 429);
  assert.equal(calls.length, 3);
  assert.deepEqual(await request(app, endpoint, { query }), first);
});
