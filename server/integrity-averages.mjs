// A narrowly defined accuracy table: task names and per-task metrics on
// separate lines, a final Avg. column, and an adjacent caption defining it.
// Never infer the averaging rule by trying subsets that fit the result.
const compact = line => line.trim().replace(/\s+/g, ' ');
const modelPrefix = /^(?:scale )?(?:model|method|architecture) /i;
const numeric = /^\d{1,3}(?:\.\d{1,6})?$/;
const tolerance = token => 0.5 * 10 ** -(token.split('.')[1]?.length || 0);

function header(first, second) {
  if (!/ (?:avg\.?|average|mean)(?: ?↑)?$/i.test(first)) return;
  if (modelPrefix.test(first) === modelPrefix.test(second)) return;
  const tasks = first.replace(modelPrefix, '').split(' ');
  if (tasks.at(-1) === '↑') tasks.pop();
  tasks.pop(); // Avg.
  if (tasks.length<2 || tasks.length>32 || tasks.some(t=>!/^[\w.-]{1,35}$/.test(t))) return;
  const metrics = second.replace(modelPrefix,'').toLowerCase()
    .replace(/acc(?:uracy)?[ _-]norm(?:alized)?/g,'acc_norm')
    .replace(/ *(↑|↓) */g,'$1 ').trim().split(' ');
  if (metrics.at(-1)==='↑') metrics.pop();
  if (metrics.length!==tasks.length) return;
  const indices = [];
  for (const [i,m] of metrics.entries()) {
    if (/^(?:acc(?:uracy)?|acc_norm)↑$/.test(m)) indices.push(i);
    else if (!/^(?:ppl|perplexity)↓$/.test(m)) return;
  }
  if (indices.length<2 || new Set(indices.map(i=>tasks[i].toLowerCase())).size!==indices.length) return;
  return {indices, width:tasks.length+1};
}

function caption(lines, start) {
  if (!/^Table \d+[.:] /i.test(lines[start])) return;
  let text = '';
  for (const line of lines.slice(start,start+8)) {
    if (text && /^(?:Table \d+|Figure \d+|\[p\.\d+\]|(?:[A-Z]|\d+(?:\.\d+)*) [A-Z])/.test(line)) break;
    text += ' '+line;
    if (text.length>1200 || /\b(?:weighted|micro|harmonic|geometric|median|excluding|except)\b/i.test(text)) return;
    const rule = /\b(?:last column|final column|avg\.?) (?:shows|is|denotes|reports|gives|represents) (?:the )?(?:unweighted |arithmetic )?(?:average|mean) (?:of|over|across) all (?:(?:benchmarks|tasks) (?:that use|using|with) )?(?:\(normalized\) |normalized )?accurac(?:ies|y)(?: as the metric)?\./i.exec(text);
    if (rule) return {name:lines[start].match(/^Table \d+/i)[0], rule:rule[0]};
  }
}

function parseRow(line, schema) {
  const cells = line.split(' ');
  const scores = cells.slice(-schema.width);
  const model = cells.slice(0,-schema.width).join(' ');
  if (!/^(?:\d+(?:\.\d+)?[KMBT] (?:params|tokens) )?[a-z][\w+./-]{0,45}(?: \d+(?:\.\d+)?[KMBT])?$/i.test(model)) return;
  if (!scores.every(s=>numeric.test(s) || /^[-–—]$/.test(s))) return;
  const printed = [...schema.indices.map(i=>scores[i]), scores.at(-1)];
  // Skip a missing accuracy, missing mean, or mixed fraction/percent scale.
  if (!printed.every(x=>numeric.test(x) && Number(x)<=100)) return {};
  if (printed.some(x=>Number(x)>1) && printed.some(x=>Number(x)>0 && Number(x)<1)) return {};
  const avg = printed.pop();
  const values = printed.map(Number);
  const mean = values.reduce((a,b)=>a+b,0)/values.length;
  const margin = tolerance(avg) + printed.reduce((sum,x)=>sum+tolerance(x),0)/values.length;
  const reported = Number(avg);
  return {model, values, expected:Number(mean.toFixed(6)), reported,
    mismatch:Math.abs(mean-reported)>margin+1e-10};
}

export function checkAverages(body) {
  if (typeof body!=='string') return [];
  const lines = body.slice(0,600_000).split(/\r?\n/).map(compact).filter(Boolean);
  const results = [];
  for (let i=0; i+2<lines.length; i++) {
    if (lines[i].length>500 || lines[i+1].length>500) continue;
    const schema = header(lines[i],lines[i+1]);
    if (!schema) continue;
    const rows = [];
    let shot = '', j = i+2, rowNumber = 0;
    for (;j<lines.length && j<i+104; j++) {
      if (/^\d{1,3}[- ]shot$/i.test(lines[j])) { shot = lines[j]; continue; }
      if (lines[j].length>500) break;
      const row = parseRow(lines[j],schema);
      if (!row) break;
      rowNumber++;
      if (row.model) rows.push({row,shot,rowNumber,line:lines[j]});
    }
    if (!rows.length) continue;
    const info = caption(lines,j);
    if (!info) continue;
    for (const {row:{model,...check},shot,rowNumber,line} of rows) {
      const label = [info.name,shot,model,'#'+rowNumber].filter(Boolean).join(' · ');
      const evidence = [lines[i],lines[i+1],line,info.rule].join(' | ');
      results.push({label,...check,evidence});
      if (results.length>=24) return results;
    }
  }
  return results;
}
