import { arxivId } from './ingest.mjs';
import { shiftMonths } from './citation-metric.mjs';

const base = id => id?.replace(/v\d+$/i, '').toLowerCase();
const fields = 'id,doi,title,cited_by_count,publication_date';
const pageSize = 100;
const sampleSize = 2000;

function record(work) {
  if (!/^https:\/\/openalex\.org\/W\d+$/.test(work?.id)) return null;
  const count = work.cited_by_count;
  return {
    id:work.id, date:shiftMonths(work.publication_date, 0),
    count:Number.isSafeInteger(count) && count >= 0 ? count : null,
  };
}

// A work may have been merged with its conference version. Resolve only
// explicit identifiers, never the response order or approximate titles.
function identifiers(work) {
  const ids = new Set();
  const doi = /^https:\/\/doi\.org\/10\.48550\/arxiv\.(.+)$/i.exec(work.doi);
  if (doi) ids.add(base(doi[1]));
  for (const location of Array.isArray(work.locations) ? work.locations : []) {
    for (const link of [location?.landing_page_url, location?.pdf_url]) {
      const id = link && arxivId(link);
      if (id) ids.add(base(id));
    }
  }
  return ids;
}

export async function openAlexCitations({ papers, topic, asOf, request }) {
  async function works(params) {
    const url = new URL('https://api.openalex.org/works');
    url.search = new URLSearchParams(params).toString();
    const data = await request(url);
    if (!Array.isArray(data?.results) || !Number.isSafeInteger(data?.meta?.count) || data.meta.count < 0)
      throw new Error('Invalid works response');
    return data;
  }

  const dois = papers.map(p => '10.48550/arxiv.' + base(p.arxivId));
  const { results } = await works({filter:'doi:' + dois.join('|'), select:fields + ',locations', per_page:'50'});
  const targets = new Map(), byId = new Map();
  for (const work of results) {
    const row = record(work);
    if (!row) continue;
    for (const id of identifiers(work)) {
      if (byId.has(id) && byId.get(id)?.id !== row.id) byId.set(id, null);
      else byId.set(id, row);
    }
  }
  const dates = [];
  for (const { arxivId, publishedAt } of papers) {
    const row = byId.get(base(arxivId));
    if (!row) continue;
    targets.set(arxivId, row);
    // Over-fetch the union once. Individual windows use only the database
    // publication date, so arXiv and publisher dates never get mixed.
    for (const day of [row.date, shiftMonths(publishedAt?.slice(0,10), 0)]) {
      if (day && day <= asOf) dates.push(day);
    }
  }
  if (!dates.length) return { targets, peers:[], complete:true };
  dates.sort();
  const from = shiftMonths(dates[0], -6), end = shiftMonths(dates.at(-1), 6);
  const filter = 'title_and_abstract.search:"' + topic + '",from_publication_date:' + from +
    ',to_publication_date:' + (end > asOf ? asOf : end);
  const incomplete = { targets, peers:[], complete:false };
  try {
    const params = {filter, select:fields, per_page:String(pageSize)};
    let data = await works({...params, page:'1'});
    const total = data.meta.count;
    const sampled = total > sampleSize;
    // A relevance-ordered prefix overrepresents highly cited works. For broad
    // topics start over with a repeatable random sample, never a top-k prefix.
    if (sampled) {
      Object.assign(params, {sample:String(sampleSize), seed:'42'});
      data = await works({...params, page:'1'});
    }
    const expected = Math.min(total, sampleSize);
    const peers = new Map();
    for (let page = 1; ; page++) {
      if (page > 1) data = await works({...params, page:String(page)});
      const offset = (page-1)*pageSize;
      if (data.results.length !== Math.min(pageSize, expected - offset)) return incomplete;
      for (const work of data.results) {
        const row = record(work);
        if (!row || peers.has(row.id)) return incomplete;
        peers.set(row.id, row);
      }
      if (peers.size >= expected) break;
    }
    return { targets, peers:[...peers.values()], complete:true, sampled };
  } catch {
    // A failed second lookup must not discard verified raw citation counts.
    return incomplete;
  }
}
