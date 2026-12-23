// The detector emits one line for each completed comparison. Count only
// validated, distinct pairs, even if the process exits before its summary.
export function eliesProgress(images, onStage) {
  const n = images.length;
  const total = n * (n + 1) / 2;
  const pairs = new Map();
  let invalid = false;
  let pending = '';
  const key = (i, j) => i * n + j;
  const valid = (i, j) => Number.isInteger(i) && Number.isInteger(j) && i >= 0 && i <= j && j < n;

  function accept(chunk) {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (invalid || !line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { invalid = true; break; }
      if (!row || !Object.hasOwn(row, 'pair')) continue;
      const pair = row.pair;
      if (!Array.isArray(pair) || pair.length !== 3 || !valid(pair[0], pair[1]) ||
          !['match', 'clear', 'sparse', 'failed'].includes(pair[2]) ||
          pairs.has(key(pair[0], pair[1]))) {
        invalid = true;
        break;
      }
      pairs.set(key(pair[0], pair[1]), pair[2]);
      onStage?.('elies', pairs.size, total);
    }
  }

  function finish(summary) {
    if (invalid) return null;
    if (summary != null) {
      // Older local adapters return only a list of positive matches.
      const matches = Array.isArray(summary) ? summary : summary.matches;
      const skipped = Array.isArray(summary) ? [] : summary.skipped;
      if (!Array.isArray(matches) || !Array.isArray(skipped) || matches.length + skipped.length > total)
        return null;
      const entries = new Map();
      for (const [rows, size] of [[matches, 2], [skipped, 3]]) {
        for (const row of rows) {
          if (!Array.isArray(row) || row.length !== size || !valid(row[0], row[1]) ||
              (size === 3 && !['failed', 'sparse'].includes(row[2]))) return null;
          const id = key(row[0], row[1]);
          if (entries.has(id)) return null;
          entries.set(id, row[2] || 'match');
        }
      }
      // A truncated stream must never silently turn its missing pairs into
      // negatives. Only summary-only adapters can omit all progress events.
      if (pairs.size && pairs.size !== total) return null;
      for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
        const id = key(i, j);
        const state = entries.get(id) || 'clear';
        if (pairs.has(id) && pairs.get(id) !== state) return null;
        pairs.set(id, state);
      }
    }
    const covered = new Set();
    const matches = [];
    const skipped = {sparse: 0, failed: 0, unattempted: total - pairs.size};
    let checkedPairs = 0;
    for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
      const state = pairs.get(key(i, j));
      if (!state) continue;
      if (state === 'failed' || state === 'sparse') {
        skipped[state]++;
        continue;
      }
      covered.add(i).add(j);
      checkedPairs++;
      if (state === 'match') matches.push({a: images[i].label, b: images[j].label});
    }
    const status = checkedPairs === total ? 'ok' : checkedPairs ? 'partial' :
      skipped.sparse === total ? 'insufficient' : 'unavailable';
    return {status, checked: covered.size, checkedPairs, attemptedPairs: pairs.size, totalPairs: total,
      skipped, pairs: checkedPairs ? matches.length : null, matches};
  }
  return {accept, finish, total};
}
