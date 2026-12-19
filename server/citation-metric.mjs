// NAIP v1, Eq. (2), https://arxiv.org/abs/2408.03934
// The caller supplies one topic, source and observation date. We approximate
// the paper's 1,000-paper cohort by excluding the target and requiring at
// least 20 usable peers. Both are local sampling choices.
const MIN_PEERS = 20;
const MAX_PEERS = 1000;
const validCount = n => Number.isSafeInteger(n) && n >= 0;

function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function shiftMonths(day, offset) {
  if (!validDay(day) || !Number.isSafeInteger(offset)) return null;
  const date = new Date(day);
  const originalDay = date.getUTCDate();
  // Day zero of the following month is the last day of the destination month.
  date.setUTCMonth(date.getUTCMonth() + offset + 1, 0);
  const year = date.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) return null;
  date.setUTCDate(Math.min(originalDay, date.getUTCDate()));
  return date.toISOString().slice(0, 10);
}

export function observedImpact(target, peers, asOf) {
  const from = shiftMonths(target?.date, -6);
  const end = shiftMonths(target?.date, 6);
  if (!from || !end || !validDay(asOf) || target.date > asOf) {
    return { score:null, mean:null, n:0, from:null, to:null, partial:false, reason:'no-date' };
  }
  const partial = end > asOf;
  const to = partial ? asOf : end;
  const seen = new Set([target.id]);
  let n = 0, sum = 0;
  for (const peer of peers) {
    if (typeof peer?.id !== 'string' || !peer.id.trim() || seen.has(peer.id) ||
        !validCount(peer.count) || !validDay(peer.date) || peer.date < from || peer.date > to) continue;
    seen.add(peer.id);
    sum += peer.count;
    if (++n === MAX_PEERS) break;
  }

  const mean = n ? sum / n : null;
  const reason = !validCount(target.count) ? 'no-count'
    : n < MIN_PEERS ? 'small-sample'
    : mean === 0 ? 'zero-mean' : null;
  // Exponential MLE gives lambda = 1 / mean. expm1 keeps small scores precise.
  const score = reason ? null : -Math.expm1(-target.count / mean);
  return { score, mean, n, from, to, partial, reason };
}
