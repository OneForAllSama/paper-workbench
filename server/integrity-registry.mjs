import { setTimeout as sleep } from 'node:timers/promises';
import { parseHtml } from './html-document.mjs';
import { modelFetch } from './network.mjs';

const MAX_REFERENCES = 12;
const CROSSREF = 'https://api.crossref.org/works';
const REF_INTEGRITY = 'https://refintegrity.com/api/check-doi';
const arxivPattern = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i;
const clean = (v, n = 500) => typeof v === 'string' ? v.replace(/\s+/gu, ' ').trim().slice(0, n) : '';
const canonical = v => clean(v).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const count = n => Number.isSafeInteger(n) && n >= 0;
const empty = (status, doi) => ({status, ...(doi && {doi}), notices:[]});

// Conservative subset of common DOI suffixes. No arbitrary URLs, filter
// delimiters, access tokens, DOI guesses from titles, or unbounded strings.
export function normalizeDoi(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  let doi = value.trim().replace(/^doi:\s*/i, '');
  if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(doi)) {
    try { doi = decodeURIComponent(doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')); }
    catch { return null; }
  }
  doi = doi.toLowerCase().replace(/[.,;]+$/, '');
  let extra = doi.split(')').length - doi.split('(').length;
  while (extra-- > 0 && doi.endsWith(')')) doi = doi.slice(0, -1);
  return doi.length <= 200 && /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/.test(doi)
    && !doi.includes('//') && !doi.split('/').some(part => !/[a-z0-9]/.test(part)) ? doi : null;
}

// Keep only bounded metadata in process memory, isolated by HTTP client.
// The public Crossref pool allows a single concurrent request. Group cited
// DOIs into one filter call rather than issuing one request per reference.
const clients = new WeakMap();
function client(fetchImpl) {
  if (!clients.has(fetchImpl)) clients.set(fetchImpl, {cache:new Map(), tail:Promise.resolve(), next:0});
  return clients.get(fetchImpl);
}

async function request(fetchImpl, url, signal) {
  const html = url.startsWith('https://arxiv.org/');
  const response = await fetchImpl(url, {
    headers:{accept:html ? 'text/html' : 'application/json', 'user-agent':'PaperWorkbench/0.3'},
    redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(18_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error('Registry unavailable');
  }
  const chunks = [];
  let length = 0;
  for await (const bytes of response.body) {
    length += bytes.length;
    if (length > 1_048_576) throw new Error('Record too large');
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (html) return body;
  const data = JSON.parse(body);
  if (!data || typeof data !== 'object') throw new Error('Invalid registry record');
  return data;
}

async function cached(fetchImpl, url, signal, parse) {
  const state = client(fetchImpl);
  const task = async () => {
    signal.throwIfAborted();
    const hit = state.cache.get(url);
    if (hit?.until > Date.now()) return structuredClone(hit.value);
    if (url.startsWith(CROSSREF) && (fetchImpl === modelFetch || fetchImpl === globalThis.fetch)) {
      const delay = state.next - Date.now();
      if (delay > 0) await sleep(delay, undefined, {signal});
      state.next = Date.now() + 1050;
    }
    const value = parse(await request(fetchImpl, url, signal));
    state.cache.delete(url);
    if (state.cache.size >= 128) state.cache.delete(state.cache.keys().next().value);
    state.cache.set(url, {value:structuredClone(value), until:Date.now()+900_000});
    return value;
  };
  if (!url.startsWith(CROSSREF)) return task();
  const job = state.tail.then(task);
  state.tail = job.catch(() => {});
  return job;
}

function notice(type, when, rawDoi) {
  if (typeof type !== 'string' || !/^[\w -]{1,64}$/.test(type)) throw new Error('Invalid notice');
  const date = /^(\d{4}-\d\d-\d\d)(?:T|$)/.exec(when)?.[1];
  const doi = normalizeDoi(rawDoi);
  return {type:type.toLowerCase().replace(/[ -]+/g, '_'), ...(date && {date}), ...(doi && {doi})};
}

function work(item, doi) {
  if (!doi || normalizeDoi(item?.DOI) !== doi) return empty('unmatched', doi);
  // update-to is the opposite direction: a notice itself is not the work
  // that it retracts. Only updated-by describes updates to this work.
  const updates = item['updated-by'] === undefined ? [] : item['updated-by'];
  if (!Array.isArray(updates) || updates.length > 100) return empty('unavailable', doi);
  const notices = new Map();
  for (const u of updates) {
    const parts = u?.updated?.['date-parts']?.[0];
    const day = Array.isArray(parts) && parts.length === 3 && parts.every(count)
      ? parts.map(n => String(n).padStart(2,'0')).join('-') : undefined;
    if (!u?.type) return empty('unavailable', doi);
    const note = notice(u.type, u.updated?.['date-time'] || day, u.DOI);
    notices.set(note.type + '/' + (note.doi || note.date || ''), note);
  }
  const title = Array.isArray(item.title) ? clean(item.title[0]) : '';
  if (!title && !notices.size) return empty('unavailable', doi);
  return {doi, title, source:'Crossref', status:notices.size ? 'notice' : 'clear', notices:[...notices.values()]};
}

function list(data) {
  if (data?.status !== 'ok' || !Array.isArray(data.message?.items)) throw new Error('Invalid works list');
  return data.message.items;
}

async function lookupDois(dois, fetchImpl, signal) {
  if (!dois.length) return [];
  try {
    if (dois.length === 1) {
      const [doi] = dois;
      const url = CROSSREF + '/' + doi.split('/').map(encodeURIComponent).join('/');
      return await cached(fetchImpl, url, signal, data => {
        if (!data) return [empty('unmatched', doi)];
        if (data.status !== 'ok' || !data.message?.DOI) throw new Error('Invalid work');
        return [work(data.message, doi)];
      });
    }
    const query = new URLSearchParams({filter:dois.map(d => 'doi:' + d).join(','), rows:String(dois.length), select:'DOI,title,updated-by'});
    return await cached(fetchImpl, CROSSREF + '?' + query, signal, data => {
      const items = list(data);
      return dois.map(doi => {
        const matches = items.filter(i => normalizeDoi(i?.DOI) === doi);
        return matches.length === 1 ? work(matches[0], doi) : empty('unmatched', doi);
      });
    });
  } catch {
    return dois.map(doi => empty('unavailable', doi));
  }
}

async function publication(title, first, fetchImpl, signal) {
  if (typeof title !== 'string' || title.length > 400 || canonical(title).length < 12 || !clean(first)) return empty('unmatched');
  const query = new URLSearchParams({'query.title':clean(title), rows:'5', select:'DOI,title,author,updated-by'});
  try {
    const items = await cached(fetchImpl, CROSSREF + '?' + query, signal, data => list(data).slice(0,5).map(item => ({
      result:work(item, normalizeDoi(item?.DOI)),
      family:canonical(item?.author?.[0]?.family), given:canonical(item?.author?.[0]?.given),
    })));
    const matches = items.filter(({result, family, given}) => result.doi && family && given
      && canonical(result.title) === canonical(title)
      && [given + family, family + given].includes(canonical(first)));
    return matches.length === 1 ? matches[0].result : empty('unmatched');
  } catch {
    return empty('unavailable');
  }
}

// A manually entered arXiv ID lacks the trusted public search metadata.
// Look up its own arXiv page, never an arbitrary link from the document.
async function fromArxiv(id, fetchImpl, signal) {
  try {
    const meta = await cached(fetchImpl, 'https://arxiv.org/abs/' + id, signal, html => {
      if (!html) return null;
      const doc = parseHtml(html);
      const read = key => doc.querySelector('meta[name="citation_' + key + '"]')?.getAttribute('content');
      if (read('arxiv_id')?.toLowerCase().replace(/v\d+$/, '') !== id) throw new Error('Wrong arXiv record');
      const doi = normalizeDoi(read('doi'));
      return {doi:doi?.startsWith('10.48550/arxiv.') ? null : doi,
        title:clean(read('title')), first:clean(read('author'))};
    });
    if (!meta) return empty('unmatched');
    if (meta.doi) return (await lookupDois([meta.doi], fetchImpl, signal))[0];
    return publication(meta.title, meta.first, fetchImpl, signal);
  } catch {
    return empty('unavailable');
  }
}

async function bibliography(doi, fetchImpl, signal) {
  if (!doi) return {status:'missing',references:[]};
  try {
    return await cached(fetchImpl, REF_INTEGRITY + '?' + new URLSearchParams({doi}), signal, data => {
      if (!data) return {status:'unmatched',doi,references:[]};
      const resolved = normalizeDoi(data.doi);
      if (!resolved) throw new Error('Invalid DOI');
      const {referenced_works_count:total, checked_count:checked, flagged_count:flagged,
        flagged_references:rows, is_retracted:retracted} = data;
      if (!count(total) || !count(checked) || !count(flagged) || flagged > checked || checked > total ||
          typeof retracted !== 'boolean' || !Array.isArray(rows) || rows.length !== flagged)
        throw new Error('Invalid reference counts');
      const references = rows.slice(0, 50).map(row => {
        const id = normalizeDoi(row.doi);
        return {...empty('notice', id), source:'RefIntegrity', title:clean(row.title),
          notices:[notice(row.status, row.update_date, row.notice_doi)]};
      });
      return {status:'ok', doi:resolved, total, checked, flagged, retracted, references};
    });
  } catch {
    return {status:'unavailable',doi,references:[]};
  }
}

// arxivId, title and authors must come from a public search entry. For a
// local library record pass only the explicitly approved identifier strings.
export async function checkRecords({doi, arxivId, title, authors, referenceDois = [], signal, fetchImpl = modelFetch, refIntegrity = false}) {
  const id = normalizeDoi(doi);
  const publicId = typeof arxivId === 'string' && arxivId.length <= 50 && arxivPattern.test(arxivId)
    ? arxivId.toLowerCase().replace(/v\d+$/, '') : null;
  const refs = Array.isArray(referenceDois) ? [...new Set(referenceDois.slice(0, 100).map(normalizeDoi)
    .filter(d => d && d !== id))].slice(0, MAX_REFERENCES) : [];
  const timeout = AbortSignal.timeout(32_000);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const targetDoi = id || (publicId && '10.48550/arxiv.' + publicId);
  const first = Array.isArray(authors) && authors[0];
  const [mapped, records, rawScan] = await Promise.all([
    !id && publicId && (title && first ? publication(title, first, fetchImpl, budget) : fromArxiv(publicId, fetchImpl, budget)),
    lookupDois(id ? [id, ...refs] : refs, fetchImpl, budget),
    refIntegrity === true && bibliography(targetDoi, fetchImpl, budget),
  ]);
  let target = id ? records.shift() : mapped || empty('missing');
  // RefIntegrity can resolve arXiv to its conference DOI. Accept this
  // alternative only on independent agreement with the Crossref match.
  const scan = rawScan?.status === 'ok' && rawScan.doi !== targetDoi && rawScan.doi !== target.doi
    ? {status:'unmatched',doi:targetDoi,references:[]} : rawScan;
  // Preserve the identity of the flagged version, even when the public
  // preprint also matched a separate conference DOI.
  if (scan?.retracted && !target.notices.some(n => n.type === 'retraction')) {
    const same = target.doi === scan.doi;
    target = {...(same && target), doi:scan.doi, status:'notice',
      source:same && target.source ? 'Crossref + RefIntegrity' : 'RefIntegrity',
      notices:[{type:'retraction'}, ...(same ? target.notices : [])]};
  }
  return {target, references:records, ...(scan && {refIntegrity:scan})};
}
