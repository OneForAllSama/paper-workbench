import { shiftMonths } from './citation-metric.mjs';

const root = 'https://api.semanticscholar.org/graph/v1/paper/';
const MAX_REQUESTS = 12;
const BATCH_SIZE = 500;
const arxivBase = value => typeof value === 'string' &&
  /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?$/i.test(value)
  ? value.replace(/v\d+$/i, '') : null;

function record(row) {
  if (typeof row?.paperId !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(row.paperId)) return null;
  const count = row.citationCount;
  return {
    id:row.paperId,
    date:shiftMonths(row.publicationDate, 0),
    count:Number.isSafeInteger(count) && count >= 0 ? count : null,
  };
}

// Use the source's publication date for both sides of the comparison. A year
// alone is insufficient, even if the API treats it as January 1 for filtering.
function windows(targets, asOf) {
  const days = new Set([...targets.values()].map(row => row.date).filter(day => day && day <= asOf));
  const ranges = [];
  for (const day of [...days].sort()) {
    const from = shiftMonths(day, -6), end = shiftMonths(day, 6);
    if (!from || !end) continue;
    const to = end > asOf ? asOf : end;
    const previous = ranges.at(-1);
    if (previous && from <= previous.to) previous.to = to;
    else ranges.push({ from, to });
  }
  return ranges;
}

export async function semanticCitations({ papers, topic, asOf, request }) {
  const targets = new Map(), versions = new Map(), peers = new Map();
  const incomplete = () => ({ targets, peers:[], complete:false });
  for (const { arxivId } of papers) {
    const base = arxivBase(arxivId);
    if (!base) continue;
    if (!versions.has(base)) versions.set(base, []);
    versions.get(base).push(arxivId);
  }
  let remaining = MAX_REQUESTS;
  const bases = [...versions.keys()];
  try {
    for (let i = 0; i < bases.length; i += BATCH_SIZE) {
      if (!remaining) return incomplete();
      remaining--;
      const batch = bases.slice(i, i + BATCH_SIZE);
      const url = new URL('batch', root);
      url.searchParams.set('fields', 'externalIds,publicationDate,citationCount');
      const result = await request(url, {
        method:'POST', headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ ids:batch.map(id => 'ARXIV:' + id) }),
      });
      if (!Array.isArray(result)) return incomplete();
      // The provider may return nulls or a different ordering. Never associate
      // a citation count by title similarity or by position in the response.
      const exact = new Map();
      for (const row of result) {
        const base = arxivBase(row?.externalIds?.ArXiv);
        const item = record(row);
        if (!item || !batch.includes(base)) continue;
        // Conflicting provider records cannot establish an unambiguous identity.
        exact.set(base, exact.has(base) && exact.get(base)?.id !== item.id ? null : item);
      }
      for (const [base, item] of exact) {
        if (item) for (const original of versions.get(base)) targets.set(original, item);
      }
    }
    const phrase = typeof topic === 'string' ? topic.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!phrase || !shiftMonths(asOf, 0)) return incomplete();
    for (const { from, to } of windows(targets, asOf)) {
      const seen = new Set();
      let token;
      do {
        if (!remaining) return incomplete();
        remaining--;
        const url = new URL('search/bulk', root);
        url.searchParams.set('query', '"' + phrase + '"');
        url.searchParams.set('publicationDateOrYear', from + ':' + to);
        url.searchParams.set('fields', 'publicationDate,citationCount');
        url.searchParams.set('sort', 'paperId:asc');
        if (token) url.searchParams.set('token', token);
        const page = await request(url);
        if (!Array.isArray(page?.data)) return incomplete();
        for (const row of page.data) {
          const item = record(row);
          if (!item) return incomplete();
          if (!peers.has(item.id)) peers.set(item.id, item);
        }
        // "total" is an estimate. Only an exhausted cursor finishes a search.
        token = page.token;
        if (token == null || token === '') break;
        if (typeof token !== 'string' || seen.has(token)) return incomplete();
        seen.add(token);
      } while (token);
    }
  } catch (error) {
    if (!targets.size || error?.name === 'AbortError' || error?.status === 499) throw error;
    return incomplete();
  }
  return { targets, peers:[...peers.values()], complete:true };
}
