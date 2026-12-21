import {literalOffsets,numberToken} from './pdf-text.mjs';
import {prepareBilingualSearch} from './bilingual-search.mjs';

// Preserve keyword intersection in the library. One match for each concept
// suffices even if a query repeats that concept in both languages.
export function libraryMatcher(raw, bilingual = true) {
  const normalize = text => text.normalize('NFKC').toLowerCase().trim();
  const query = normalize(raw);
  // Keep a separated sign or percentage unit with its value during keyword intersection.
  const words = query.match(new RegExp(numberToken.source + '(?=\\s|$)|\\S+', 'gu')) || [];
  const numeric = query.match(numberToken)?.[0] === query;
  const contains = (source,term) => !literalOffsets(source,term).next().done;
  const plan = prepareBilingualSearch(bilingual && query.length <= 300 ? query : '');
  const required = plan.hits(query).length;
  function score(text) {
    const source = normalize(text);
    if (!query) return 4;
    if (contains(source,query)) return 4;
    if (words.length>1 && words.every(word=>contains(source,word))) return 3;
    if (!required || (!numeric && !plan.hints.length)) return 0;
    const hits=plan.hits(source);
    if (hits.length < required) return 0;
    return hits.reduce((sum,h)=>sum+h.weight,0)/required;
  }
  return {score,hints:plan.hints};
}
