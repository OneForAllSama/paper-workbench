import { prepareBilingualSearch } from "../shared/bilingual-search.mjs";
import { literalOffsets, normalizeWithOffsets, numberToken } from "../shared/pdf-text.mjs";
import { searchPdfText, type PdfIndexedPage, type PdfSearchIndex, type PdfSearchMatch } from "./pdf-search";

// Index offsets are normalized UTF-16 positions. Paint only the original PDF
// spans at this occurrence, never the page's first occurrence of a synonym.
function mapOccurrence(page: PdfIndexedPage, from: number, to: number) {
  const start = page.starts[from], end = page.ends[to - 1];
  const ranges: PdfSearchMatch["ranges"] = [];
  let lo = 0, hi = page.runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (page.runs[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < page.runs.length && page.runs[i].start < end; i++) {
    const run = page.runs[i];
    const left = Math.max(start, run.start), right = Math.min(end, run.end);
    if (right > left) ranges.push({ itemIndex: run.itemIndex, start: left - run.start, end: right - run.start });
  }
  return ranges;
}

/** Reader search only. Source citations continue to use literal searchPdfText. */
export function searchPdfBilingual(index: PdfSearchIndex, query: string, limit = 5000) {
  const needle = normalizeWithOffsets(query).text.trim();
  const literal = () => ({ ...searchPdfText(index, query, limit), hints: [] as string[] });
  if (!needle || needle.length > 300) return literal();
  const plan = prepareBilingualSearch(needle);
  // Preserve precise phrase searches such as names outside the term list.
  // Numeric queries use the shared matcher's sign and number boundaries.
  const numeric = needle.match(numberToken)?.[0] === needle;
  if (!numeric && !plan.hints.length && !(/\p{Script=Han}/u.test(needle) && /[a-z]/i.test(needle))) return literal();

  const matches: PdfSearchMatch[] = [];
  const finish = (truncated: boolean) => {
    for (const match of matches) match.total = matches.length;
    return { matches, truncated, hints: plan.hints };
  };
  function add(page: PdfIndexedPage, start: number, end: number) {
    if (matches.length >= limit) return false;
    const ranges = mapOccurrence(page, start, end);
    if (ranges.length) matches.push({
      key: `mixed:${page.page}:${start}:${end}`, page: page.page,
      query: page.text.slice(start, end), ranges, index: matches.length, total: 0,
    });
    return true;
  }

  // Literal phrases precede individual terms. Avoid highlighting "encoder"
  // inside "autoencoder", and don't count words within a full match twice.
  const exact = new Map<PdfIndexedPage, {start: number; end: number}[]>();
  const leftBound = /^[a-z0-9]/.test(needle), rightBound = /[a-z0-9]$/.test(needle);
  for (const page of numeric ? [] : index.pages) {
    const spans = [];
    for (const start of literalOffsets(page.text, needle)) {
      const end = start + needle.length;
      if ((leftBound && /[a-z0-9]/.test(page.text[start - 1] || "")) ||
          (rightBound && /[a-z0-9]/.test(page.text[end] || ""))) continue;
      if (!add(page, start, end)) return finish(true);
      spans.push({ start, end });
    }
    if (spans.length) exact.set(page, spans);
  }

  // Rank pages by concept coverage before mapping their matches to PDF runs.
  const ranked = index.pages.map(page => ({page, score: plan.score(page.text)}))
    .filter(({score}) => score > 0)
    .sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  for (const {page} of ranked) {
    const spans = exact.get(page) || [];
    let n = 0;
    // Each exact phrase can contain several hits. Reserve room for them
    // before applying the cap, or deduplication can hide a truncated result.
    const covered = spans.reduce((sum, span) => sum + span.end - span.start, 0);
    for (const hit of plan.matches(page.text, limit - matches.length + covered + 1)) {
      while (n < spans.length && spans[n].end <= hit.start) n++;
      if (n < spans.length && spans[n].start < hit.end) continue;
      if (!add(page, hit.start, hit.end)) return finish(true);
    }
  }
  return finish(false);
}
