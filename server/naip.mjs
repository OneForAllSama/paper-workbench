import { randomUUID } from 'node:crypto';
import { readSse } from '../shared/sse.mjs';
import { modelFetch } from './network.mjs';

// Gradio 5 API of ssocean/Newborn_Article_Impact_Predict. Only v1 predicts impact.
const origin = 'https://ssocean-newborn-article-impact-predict.hf.space';
export const impactModel = 'ssocean/NAIP';
const loopback = hostname => ['localhost','127.0.0.1','[::1]'].includes(hostname);

// An invalid private endpoint must never fall back to the public Space.
export function impactTarget() {
  const setting = process.env.PAPER_WORKBENCH_NAIP_API_URL?.trim();
  if (!setting) return {kind:'space', origin};
  const url = URL.parse(setting);
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== '/v1/impact' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname)))) return {kind:'invalid'};
  const name = process.env.PAPER_WORKBENCH_NAIP_ROUTE_NAME?.trim() || '';
  const label = /^[\p{L}\p{N} ·._-]{1,60}$/u.test(name) ? name : '';
  return {kind:'api', origin:label ? label+' ('+url.origin+')' : url.origin, url:url.href};
}

export function naipFetch(url, options) {
  // Keep loopback and SSH tunnels out of HTTP_PROXY.
  return loopback(new URL(url).hostname) ? fetch(url, options) : modelFetch(url, options);
}

class ImpactError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    if (status) this.status = status;
    if (code === 'IMPACT_ABORTED') this.name = 'AbortError';
    if (code === 'IMPACT_TIMEOUT') this.name = 'TimeoutError';
  }
}

const invalid = () => new ImpactError('IMPACT_INVALID_RESPONSE', 'Invalid NAIP response.');

function parseScores(result) {
  const rows = result?.[0]?.data;
  if (!Array.isArray(rows)) throw invalid();
  const read = label => rows.find(row => Array.isArray(row) && row[0] === label)?.[1];
  const score = read('Final Score');
  const rawScore = read('Raw Score');
  return validatedScores(score, rawScore);
}

function validatedScores(score, rawScore) {
  if (!Number.isFinite(rawScore) || !Number.isFinite(score) || score < 0 || score > 1) throw invalid();
  return { score, rawScore };
}

// Gradio's short /call route can emit just "error: null". The official queue
// protocol preserves the difference between quota, authentication and other failures.
function remoteFailure(message) {
  if (/quota|rate.limit|runs limit|too many requests|queue.full/i.test(message))
    return new ImpactError('IMPACT_HTTP', 'NAIP quota unavailable.', 429);
  if (/unauthorized|sign in|log in|authentication|invalid token/i.test(message))
    return new ImpactError('IMPACT_HTTP', 'NAIP authentication failed.', 401);
  if (/gpu.*unavailable|no gpu.*available|gpu.*busy/i.test(message))
    return new ImpactError('IMPACT_REMOTE', 'NAIP GPU unavailable.');
  return new ImpactError('IMPACT_REMOTE', 'NAIP prediction failed.');
}

async function request({ title, abstract }, fetchImpl, signal, version) {
  const target = impactTarget();
  if (target.kind === 'invalid' || (version !== 'v1' && !(version === 'v2.1' && target.kind === 'space')))
    throw new ImpactError('IMPACT_CONFIG', 'Invalid NAIP API setting.');
  const custom = target.kind === 'api';
  const token = (custom ? process.env.PAPER_WORKBENCH_NAIP_API_KEY : process.env.PAPER_WORKBENCH_NAIP_TOKEN)?.trim();
  async function send(url, options) {
    // Keep credentials separate and never forward them on redirects.
    if (token) options.headers[custom ? 'Authorization' : 'X-HF-Authorization'] = 'Bearer ' + token;
    const res = await fetchImpl(url, { ...options, redirect: 'error', signal });
    if (!res.ok || signal.aborted) {
      void res.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      throw new ImpactError('IMPACT_HTTP', 'NAIP returned HTTP ' + res.status + '.', res.status);
    }
    return res;
  }

  if (custom) {
    const res = await send(target.url, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:impactModel, title, abstract}),
    });
    const output = await res.json();
    if (output?.model !== impactModel) throw invalid();
    return validatedScores(output.score, output.rawScore);
  }

  // Look up the function by name rather than assuming the UI's button order.
  const config = await send(origin + '/config', { method: 'GET', headers: { Accept: 'application/json' } });
  const dependencies = (await config.json())?.dependencies;
  const fn = Array.isArray(dependencies) && dependencies.find(d => d?.api_name === 'predict');
  if (!Number.isSafeInteger(fn?.id) || fn.id < 0) throw invalid();
  signal.throwIfAborted();
  const session = randomUUID();
  const task = await send(origin + '/gradio_api/queue/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [title, abstract, version], fn_index: fn.id, session_hash: session }),
  });
  const id = (await task.json())?.event_id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw invalid();
  signal.throwIfAborted();
  const { body } = await send(origin + '/gradio_api/queue/data?session_hash=' + session, {
    method: 'GET', headers: { Accept: 'text/event-stream' },
  });
  if (!body) throw invalid();
  for await (const { event, data } of readSse(body)) {
    if (event === 'error') throw remoteFailure(data);
    const message = JSON.parse(data);
    if (!message || (message.event_id && message.event_id !== id)) continue;
    if (message.msg === 'queue_full' || message.msg === 'unexpected_error' ||
        (message.msg === 'log' && message.level === 'error')) throw remoteFailure(data);
    if (message.msg === 'close_stream') break;
    if (message.msg !== 'process_completed') continue;
    if (message.success === false || message.output?.error) throw remoteFailure(data);
    if (message.success !== true || message.event_id !== id) throw invalid();
    return parseScores(message.output?.data);
  }
  throw invalid();
}

// A single deadline covers queueing, inference and reading the event stream.
function predictionTimeout() {
  const ms = Number(process.env.PAPER_WORKBENCH_NAIP_TIMEOUT_MS);
  return impactTarget().kind === 'api' && Number.isInteger(ms) && ms >= 1000 && ms <= 300000 ? ms : 90000;
}
export async function predictImpact(paper, { fetchImpl = naipFetch, signal, timeoutMs = predictionTimeout(), version = 'v1' } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeoutMs);
  try {
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    controller.signal.throwIfAborted();
    const stopped = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([request(paper, fetchImpl, controller.signal, version), stopped]);
  } catch (error) {
    // Never forward provider text, request details or the caller's abort reason.
    if (signal?.aborted) throw new ImpactError('IMPACT_ABORTED', 'NAIP prediction cancelled.');
    if (controller.signal.aborted) throw new ImpactError('IMPACT_TIMEOUT', 'NAIP prediction timed out.');
    if (error instanceof ImpactError) throw error;
    if (error instanceof SyntaxError) throw invalid();
    throw new ImpactError('IMPACT_NETWORK', 'Could not reach NAIP.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
