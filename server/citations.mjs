import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, modelFetch } from './network.mjs';
import { optionalCache } from './search-score-cache.mjs';
import { observedImpact } from './citation-metric.mjs';
import { openAlexCitations } from './openalex-citations.mjs';
import { semanticCitations } from './semantic-citations.mjs';

const DAY = 86_400_000;
const hash = value => createHash('sha256').update(value).digest('hex');
const baseTopic = query => query.trim().replace(/\s+/gu,' ');
export function citationTopic(query) {
  if (typeof query !== 'string') return;
  const topic = baseTopic(query);
  // Never interpret a URL, an author e-mail or provider filter syntax as a topic.
  if (topic.length <= 120 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+'’&()–-]*$/u.test(topic)) return topic;
}

export function citationRows(papers, {targets, peers, complete}, asOf) {
  // Make a stable choice when >1000 papers fall in one window. Input order
  // from the literature service can depend on citation count or relevance.
  const shuffled = peers.map(p => [hash(p.id), p]).sort(([a],[b]) => a.localeCompare(b)).map(([,p]) => p);
  const rows = {};
  for (const paper of papers) {
    const target = targets.get(paper.arxivId);
    if (!target) {
      rows[paper.id] = {count:null, score:null, n:0, reason:'unmatched'};
      continue;
    }
    const metric = observedImpact(target, complete ? shuffled : [], asOf);
    if (!complete && metric.reason === 'small-sample') metric.reason = 'incomplete';
    rows[paper.id] = {...target,...metric};
  }
  return rows;
}

function cache(directory) {
  const access = optionalCache(join(directory,'citations.sqlite'));
  return {
    get(key, now) {
      return access(false, db => {
        const row = db.prepare('SELECT time, value FROM citations WHERE digest = ?').get(key);
        if (!row || now < row.time || now-row.time >= 7*DAY) return;
        const result = JSON.parse(row.value);
        if (!result?.rows || typeof result.rows !== 'object') return;
        return {...result, fresh:now-row.time < (result.complete ? DAY : 300_000)};
      });
    },
    put(key, time, result) {
      access(true, db => {
        db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS citations (digest TEXT PRIMARY KEY, time INTEGER NOT NULL, value TEXT NOT NULL) STRICT');
        db.prepare('INSERT OR REPLACE INTO citations VALUES (?,?,?)').run(key,time,JSON.stringify(result));
        db.prepare('DELETE FROM citations WHERE time < ? OR rowid IN (SELECT rowid FROM citations ORDER BY time DESC, rowid DESC LIMIT -1 OFFSET 100)').run(time-7*DAY);
        db.exec('COMMIT');
      });
    },
  };
}

async function boundedJson(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    if ((bytes += chunk.byteLength) > 4*1024*1024) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function citationService({directory, fetchImpl=modelFetch, now=Date.now,
  s2Key=process.env.PAPER_WORKBENCH_S2_API_KEY?.trim(),
  oaKey=process.env.PAPER_WORKBENCH_OPENALEX_API_KEY?.trim()}) {
  const provider = s2Key ? 'Semantic Scholar' : 'OpenAlex';
  const lookup = s2Key ? semanticCitations : openAlexCitations;
  const storage = cache(directory);
  const keyFor = (topic, papers) => hash(JSON.stringify([1,provider,topic,papers.map(p=>p.id).sort()]));
  let active, nextRequest=0, cooldown=0;

  function read(query, papers) {
    const topic = citationTopic(query);
    if (!topic || !papers?.length) return;
    const saved = storage.get(keyFor(topic,papers), now());
    if (saved) return {...saved, topic};
  }

  async function request(signal, url, options={}) {
    const expected = s2Key ? 'https://api.semanticscholar.org' : 'https://api.openalex.org';
    if (url.origin !== expected || url.username || url.password ||
        !(s2Key ? ['/graph/v1/paper/batch','/graph/v1/paper/search/bulk'].includes(url.pathname) : url.pathname==='/works'))
      throw new Error('Invalid source');
    const headers = {...options.headers, Accept:'application/json'};
    if (s2Key) headers['x-api-key'] = s2Key;
    else if (oaKey) url.searchParams.set('api_key',oaKey);
    if (Date.now() < nextRequest) await sleep(nextRequest-Date.now(),undefined,{signal});
    nextRequest = Date.now() + (s2Key ? 1050 : 150);
    const response = await fetchImpl(url.href, {...options, headers, redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    if (!response.ok) {
      if (response.status === 429) cooldown = now()+60_000;
      await response.body?.cancel();
      throw new Error('Provider unavailable');
    }
    return boundedJson(response);
  }

  async function load(key, topic, papers, saved, signal) {
    const started = now();
    const asOf = new Date(started).toLocaleDateString('sv-SE');
    const unavailable = () => new ApiError('Citation data unavailable. Try again later.', cooldown > now() ? 429 : 503);
    let data;
    try {
      data = await lookup({papers, topic, asOf, request:(...args)=>{
        if (now()-started > 75_000) throw unavailable();
        return request(signal,...args);
      }});
    } catch { throw unavailable(); }
    signal.throwIfAborted();
    // Do not overwrite a good observation with a failed or empty refresh.
    if (saved && (!data.targets.size || (!data.complete && saved.complete))) throw unavailable();
    const result = {
      provider, asOf, fetchedAt:new Date(started).toISOString(), complete:data.complete, sampled:!!data.sampled,
      rows:citationRows(papers,data,asOf),
    };
    storage.put(key, started, result);
    return {...result, topic, fresh:true};
  }

  async function update(query, papers, refresh=false, signal) {
    const topic = citationTopic(query);
    if (!topic) throw new ApiError('Enter a short research topic.');
    if (!papers?.length) throw new ApiError('Repeat the public arXiv search first.',409);
    const key = keyFor(topic,papers);
    const saved = read(topic,papers);
    if (saved?.fresh && !refresh) return saved;
    signal?.throwIfAborted();
    if (!active) {
      if (cooldown > now()) throw new ApiError('Citation service busy. Retry later.',429);
      const controller = new AbortController();
      active = {key, controller, readers:0, promise:load(key,topic,papers,saved,controller.signal)};
    }
    if (active.key !== key) throw new ApiError('Citation service busy. Retry later.',429);
    const job = active;
    job.readers++;
    // Switching queries cancels the remaining pages once the last client
    // leaves. A second tab viewing the same search can still finish its job.
    const leave = () => {
      signal?.removeEventListener('abort', leave);
      if (--job.readers === 0) {
        if (active === job) active = undefined;
        job.controller.abort();
      }
    };
    signal?.addEventListener('abort', leave, {once:true});
    try { return await job.promise; }
    finally { if (!signal?.aborted) leave(); }
  }
  return {provider, read, update};
}
