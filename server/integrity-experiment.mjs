import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelFetch } from './network.mjs';

// Optional Metacheck integration. Protocol and module schema:
// https://github.com/scienceverse/surf-research-cloud#the-web-interface-a-report-from-any-programming-language
const modules = ['marginal', 'stat_check', 'stat_p_exact', 'stat_p_nonsig', 'stat_effect_size', 'ethics_check'];

export function metacheckOrigin() {
  const url = process.env.PAPER_WORKBENCH_METACHECK_URL?.trim();
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/api\/check$/.test(url)) return null;
  try { return new URL(url).origin; }
  catch { return null; }
}

async function readJson(response, maxBytes) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Metacheck cannot provide a report.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Metacheck response too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Probe before advertising this tool and again just before sending any PDF.
// An endpoint string alone cannot tell whether local conversion is running.
async function localConverter(origin, fetchImpl, signal) {
  const deadline = AbortSignal.timeout(2000);
  const health = await readJson(await fetchImpl(origin + '/api/health', {
    redirect: 'error', headers: {accept:'application/json'}, cache:'no-store',
    signal: signal ? AbortSignal.any([signal,deadline]) : deadline,
  }),65536);
  return health?.status === 'ok' && health.local === true && !health.bibr && health.grobid === 'local'
    && health.convert_backup === 'none' && !health.draining;
}

export async function metacheckReady({fetchImpl = globalThis.fetch,signal} = {}) {
  const origin = metacheckOrigin();
  if (!origin) return false;
  try {
    return await localConverter(origin, fetchImpl === modelFetch ? globalThis.fetch : fetchImpl, signal);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

// Call only when selected by the user. Never send papers to the public service or
// to an installation configured to forward PDFs to a remote converter.
export async function runMetacheck({ pdfBytes, signal, fetchImpl = globalThis.fetch }) {
  const origin = metacheckOrigin();
  const empty = status => ({ status, checks: [] });
  if (!origin) return empty('disabled');
  if (!(pdfBytes instanceof Uint8Array) || !Buffer.from(pdfBytes.subarray(0, 1024)).includes('%PDF-')) return empty('invalid');
  if (pdfBytes.byteLength > 50_000_000) return empty('too-large');
  // Bypass any workspace HTTP proxy for both requests to loopback.
  if (fetchImpl === modelFetch) fetchImpl = globalThis.fetch;
  const options = { redirect: 'error', headers: { accept: 'application/json' } };
  const timeout = ms => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  try {
    signal?.throwIfAborted();
    if (!await localConverter(origin,fetchImpl,signal)) return empty('unavailable');
    const body = new FormData();
    body.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'paper.pdf');
    body.append('modules', modules.join(','));
    for (const field of ['report', 'paper', 'crossref', 'run_code']) body.append(field, 'false');
    signal?.throwIfAborted();
    const report = await readJson(await fetchImpl(origin + '/api/check', {
      ...options, method: 'POST', body, signal: timeout(120_000),
    }), 4_000_000);
    const checks = [];
    for (const [name, item] of Object.entries(report?.modules ?? {})) {
      const key = typeof item?.module === 'string' ? item.module : name;
      if (!modules.includes(key) || typeof item?.summary_text !== 'string') continue;
      const detail = item.summary_text.replace(/\s+/g, ' ').trim().slice(0, 500);
      // The official worker returns this literal when an R module throws.
      // A valid HTTP response can therefore contain zero actual checks.
      if (detail && detail !== 'Error running module' && !checks.some(item => item.key === key))
        checks.push({ key, detail });
      if (checks.length >= modules.length) break;
    }
    return checks.length ? { status: 'ok', checks } : empty('unavailable');
  } catch {
    signal?.throwIfAborted();
    return empty('unavailable');
  }
}

// Only the six numbers for a user-specified single binary test set are sent
// over stdin. There is no repository checkout or execution of supplied config.
const script = fileURLToPath(new URL('../tools/integrity-experiment/check.py', import.meta.url));
function pythonPath() {
  const file = process.env.PAPER_WORKBENCH_MLSCORECHECK_PYTHON;
  if (!file || !isAbsolute(file)) return null;
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile() ? file : null;
  } catch { return null; }
}
export function hasMlscorecheck() {
  return !!pythonPath();
}

let active = false;
export async function checkBinary({ p, n, acc, sens, spec, eps, signal } = {}) {
  const python = pythonPath();
  const failed = { status: 'unavailable' };
  if (!python || active || ![p,n].every(v => Number.isSafeInteger(v) && v > 0) || p + n > 1_000_000
      || ![acc, sens, spec, eps].every(v => Number.isFinite(v) && v >= 0 && v <= 1)
      || eps > 0.05 || (2 * eps * p + 2) * (2 * eps * n + 2) > 1_000_000) return failed;
  active = true;
  try {
    signal?.throwIfAborted();
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', '-B', script], {
        signal, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 16_384,
        env: { OPENBLAS_NUM_THREADS:'1', OMP_NUM_THREADS:'1', MKL_NUM_THREADS:'1',
          ...(process.platform === 'win32' && { SystemRoot:process.env.SystemRoot }) },
      }, (error, output) => error ? reject(error) : resolve(output));
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify({ p, n, acc, sens, spec, eps }));
    });
    const result = JSON.parse(stdout);
    if (typeof result?.inconsistent === 'boolean') return { status:'ok', inconsistent:result.inconsistent };
  } catch { signal?.throwIfAborted(); }
  finally { active = false; }
  return failed;
}
