// Screening signals only. Nothing in this module executes a paper or a pasted config.
import { checkAverages } from './integrity-averages.mjs';
import { normalizeDoi } from './integrity-registry.mjs';
export { metacheckOrigin, runMetacheck } from './integrity-experiment.mjs';

const maxText = 600_000;
const maxConfig = 32_000;
const maxRefs = 200;
const maxMetrics = 40;
const compact = value => value.replace(/\s+/g, ' ').trim();
const asText = value => typeof value === 'string' ? value : '';

// Evidence of a mention, not proof of availability or successful replication.
const indicators = {
  pseudo: /\bpseudo[ -]?code\b|\balgorithm\s+\d+\s*[:.\-]|伪代码/iu,
  code: /\b(?:github|gitlab|bitbucket)\.(?:com|org)\/[\w.-]+\/[\w.-]+|\b(?:we (?:open[- ]source|release|provide) (?:the |our )?(?:source )?code|(?:source )?code (?:is )?(?:publicly )?(?:available|released|open[- ]sourced))\b|(?:公开|开源)代码|代码(?:已)?开源/iu,
  data: /\b(?:public(?:ly (?:available|released))?|open[- ]source|open) (?:[\w-]+ ){0,2}data ?sets?\b|\bhuggingface\.co\/datasets\/|\bdataset (?:is )?(?:publicly )?available\b|公开数据集|开源数据集/iu,
  splits: /\btrain(?:ing)?[ ,/\-]+(?:(?:val(?:idation)?|dev)[ ,/\-]+)?(?:and )?test (?:sets?|splits?|partitions?)\b|\b(?:test|train(?:ing)?|val(?:idation)?|dev|data(?:set)?) splits?\b|\b\d+(?:\.\d+)?\s*% (?:for )?(?:training|validation|testing)\b|数据(?:集)?划分|训练集.{0,25}测试集/iu,
  dependencies: /\b(?:pytorch|tensorflow|python|cuda|jax|transformers|torch|triton)\s*(?:(?:version|v)\s*)?[=~<>]{0,2}\d+\.\d+|\b(?:requirements\.txt|environment\.ya?ml|pyproject\.toml|dockerfile)\b/iu,
  hardware: /\b(?:NVIDIA\s+)?(?:[ABHV][12]00|[ABH]30|RTX\s*\d{4}|L40S?|TPU[- ]?v\d+|MI[23]00X?)\b|\b\d+\s*(?:GPUs?|TPUs?)\b|显存.{0,8}\d+\s*GB/iu,
  setup: /\b(?:learning rate|batch size|weight decay|random seed|training steps|epochs?|optimizer)\s*(?:(?:of|is|was|to|set to)\s+|[=:]\s*)?(?:[.\d]|adam|sgd)|\b\d+\s+(?:epochs?|training steps)\b|(?:学习率|批大小|随机种子)\s*[为=:：]?\s*[.\d]/iu,
};

// Mentions in methods sections can lack a version, a release claim or the
// literal words "train/test". Keep the surrounding usage as review evidence.
const usage = {
  data: /\b(?:ImageNet(?:-[\dk]+)?|(?:MS )?COCO(?: 20\d\d)?|ADE20K|CIFAR[- ]?\d+|MNIST|GLUE|SQuAD|SlimPajama|RedPajama|FineWeb|Common Crawl|WikiText[- ]?\d+|Cityscapes|Pascal VOC)(?: \[\d+\])? (?:data ?set|benchmark|train(?:ing)?|validation|test)\b|\b(?:train(?:ed|ing)?|evaluat(?:e|ed|ing)|test(?:ed|ing)?|experiments?) (?:\w+ ){0,3}on (?:the )?(?:ImageNet(?:-[\dk]+)?|COCO|ADE20K|CIFAR[- ]?\d+|MNIST|GLUE|SQuAD|SlimPajama|RedPajama|FineWeb|WikiText[- ]?\d+|Cityscapes)\b/iu,
  splits: /\b(?:train(?:ing)?(?:20\d\d)? (?:set|split|partition|images|examples|samples))\b[^.!?]{0,100}\b(?:val(?:idation)?|dev|test)(?:20\d\d)? (?:set|split|partition|images|examples|samples)\b/iu,
  dependencies: /\b(?:build (?:on|upon)|built (?:on|upon|with)|rel(?:y|ied) on|implement(?:ed)?(?: (?:our|the) (?:model|method|experiments?))? (?:in|using|with)|we use(?:d)?|using) (?:the )?(?:PyTorch|TensorFlow|JAX|Keras|MMDetection|MMSegmentation|Detectron2|DeepSpeed|Hugging Face Transformers|scikit-learn|Triton|CUDA|Python)\b/iu,
};
function findEvidence(text, key) {
  // Prefer a concrete implementation or experiment to a benchmark example.
  const context = {
    hardware: /\b(?:train(?:ing|ed)?|we (?:use|used))\b[^.!?]{0,48}\b(?:\d+\s*[×x]?\s*)?(?:(?:NVIDIA |RTX )*(?:[ABHV][12]00|4090|3090|L40S?))\s*(?:GPUs?)?\b/i,
    dependencies: /\b(?:pure |using |with )?(?:PyTorch|TensorFlow|JAX|Triton)(?: \([^)]{1,40}\))? (?:implementation|kernel|library)\b/i,
  };
  const match = context[key]?.exec(text) || indicators[key].exec(text) || usage[key]?.exec(text);
  if (!match) return { key };
  const start = Math.max(0, match.index - 45);
  return { key, evidence: compact(text.slice(start, Math.min(match.index + match[0].length + 65, start + 175))) };
}

// Treat DOI-like tokens outside a reference section conservatively. Only explicit,
// unambiguous front-matter DOIs are candidates for an article's own record.
const doiPattern = /\b10\.\d{4,9}\/[-._;()/:a-z0-9]{1,180}(?![-._;()/:a-z0-9])/gi;
function dois(text) {
  const found = new Set();
  for (const [raw] of text.matchAll(doiPattern)) {
    const doi = normalizeDoi(raw);
    if (doi) found.add(doi);
    if (found.size > maxRefs) break;
  }
  return [...found];
}
function parts(text) {
  const heading = /^(?:[ \t]*#{1,4})?[ \t]*(?:\d+(?:\.\d+)?[.)]?[ \t]+)?(?:references|bibliography|参考文献)[ \t]*[:：]?[ \t]*(?=$|\[\d+\])/im.exec(text);
  // Pasted lists often omit the heading. Only interpret them as a bibliography
  // when every nonblank line is a numbered entry or an explicit DOI.
  const itemStart = /^(?:\[\d+\]|\d+\.[ \t]|(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\/)/i;
  const list = !heading && itemStart.test(text)
    ? text.split('\n').map(s => s.trim()).filter(Boolean) : [];
  const referencesOnly = list.length > 1 && list.every(line =>
    itemStart.test(line)
      && /\b10\.\d{4,9}\//.test(line));
  const body = heading ? text.slice(0, heading.index) : referencesOnly ? '' : text;
  const refs = heading ? text.slice(heading.index + heading[0].length) : referencesOnly ? text : '';
  // A lettered appendix often starts on a new page without the word
  // "Appendix". Keep the heading narrow to avoid treating titles as evidence.
  const appendix = /^(?:[ \t]*#{1,4})?[ \t]*(?:appendi(?:x|ces)\b|supplementary (?:material|information)\b|附录|[a-z](?:\.\d+)*[.:]?[ \t]+(?:(?:additional|extended|further|more)[ \t]+)?(?:related work|(?:experimental|training|architecture|implementation)[ \t]+(?:details|setup|settings|configuration|hyperparameters)|hyperparameters|experiments|ablation stud(?:y|ies))[.:]?[ \t]*$)/im.exec(refs);
  const front = body.slice(0, 2500).split(/\b(?:abstract|introduction)\b|摘要|引言/i)[0];
  const candidates = dois(front.split('\n').filter(line =>
    /^\s*(?:doi\s*[:：]?\s*|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(line)
  ).join('\n'));
  const doi = candidates.length === 1 ? candidates[0] : undefined;
  const refsOnly = refs.slice(0, appendix?.index);
  const referenceDois = dois(refsOnly).filter(d => d !== doi);
  return {
    body: appendix ? body + '\n' + refs.slice(appendix.index) : body,
    doi, referenceDois: referenceDois.slice(0, maxRefs),
    referenceListFound: Boolean(heading) || referencesOnly, referencesTruncated: referenceDois.length > maxRefs,
  };
}

const confLabels = {
  learning_rate: 'learning[ _-]+rate|lr|学习率',
  batch_size: '(?:train[ _-]+)?batch[ _-]+size|批大小',
  seed: '(?:random[ _-]+)?seed|随机种子',
  epochs: '(?:num[ _-]+(?:train[ _-]+)?)?epochs?|训练轮数',
  max_steps: '(?:max|training)[ _-]+(?:steps|iterations)|训练步数',
  optimizer: 'optim(?:izer)?|优化器',
  weight_decay: 'weight[ _-]+decay|权重衰减',
};

const maxValuesPerSetting = 4;
const optimizers = 'adamw?|sgd|lamb|lion|adafactor|rmsprop';
const decimal = String.raw`(?:\d{1,12}(?:\.\d{1,14})?|\.\d{1,14})`;
const count = String.raw`(?:\d{1,3}(?:,\d{3}){1,3}|\d{1,12})`;
const literal = String.raw`${decimal}(?:e[+-]?\d{1,3})?`;
// PDF text extraction can flatten an exponent into a superscript, a minus
// sign next to the 10, or a space-separated sequence of glyphs.
const power = String.raw`10(?: *\^ *\{? *[+-]? *\d{1,3} *\}?| *- *\d{1,3}|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3})`;
const scientific = String.raw`(?:(?:${decimal} *(?:×|x|·|\\times|\\cdot) *)?${power}|${decimal} *e *[+-]? *\d{1,3})`;
function normalizedSetting(raw, key) {
  if (key === 'optimizer') return raw.toLowerCase();
  const token = raw.replace(/10([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/, '10^$1').normalize('NFKC')
    .replace(/−/g, '-').replace(/[ ,{}]/g, '')
    .replace(/(?:×|x|·|\\times|\\cdot)10\^?/i, 'e').replace(/^10(?:\^|(?=-))/, '1e');
  const n = Number(token.replace(/k$/i, 'e3'));
  if (!Number.isFinite(n) || (n === 0 && /[1-9]/.test(token.split(/e/i)[0]))) return;
  if (['batch_size','epochs','max_steps','seed'].includes(key)
    && (!Number.isSafeInteger(n) || (key !== 'seed' && n === 0))) return;
  return String(n);
}

function configValues(text, key, paper) {
  const values = new Map();
  if (!text) return values;
  const numeric = paper ? String.raw`(?:${scientific}|${count}|${decimal})${key==='max_steps'?'k?':''}` : literal;
  const pattern = key === 'optimizer' ? optimizers : numeric;
  const join = String.raw`(?:(?:(?:is|was) )?set to|of|was|is|to|为|设为|设置为|[:：=])`;
  const suffix = paper ? String.raw`(?! *\[p\.\d+\]|[\w%⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d|,\d|[ \t]*(?:[×·*/^+%]|\\times|\\cdot|x *\d|[-–—] *\d|(?:to|or|e) *[+-]?\d))`
    : String.raw`(?=["']?(?:[ \t]*(?:$|[,;}\])\r\n])|[ \t]+--[a-z]))`;
  const prefix = String.raw`(?<![\w-])(?:--)?(?:${confLabels[key]})(?:(?!\w)|(?<=[\u4e00-\u9fff])(?=\d))["']?[ \t]*(?:${join}[ \t]*)?`;
  const rules = [new RegExp(String.raw`${prefix}["']?${paper?'\\$?':''}(${pattern})${suffix}`, 'gi')];
  if (paper && key === 'learning_rate') {
    // Two model-specific values may share a single label.
    rules.push(new RegExp(String.raw`${prefix}${numeric} for [a-z/ -]{1,45} and (${numeric}) for\b`, 'gi'));
  }
  // Pasted code/config supports only literal assignments. Never treat
  // arithmetic expressions as values or infer a value from a comment.
  if (paper && (key === 'epochs' || key === 'max_steps')) {
    const unit = key === 'epochs' ? 'epochs?\\b|个?轮(?:训练)?' : 'training steps?\\b|iterations?\\b|步训练';
    rules.push(new RegExp(String.raw`(?<![\w.,+–—\-])(${numeric})[ -]?(?:${unit})`, 'gi'));
  }
  if (paper && key === 'optimizer') {
    rules.push(new RegExp(String.raw`\b(${optimizers}) +optimi[sz]er\b`, 'gi'));
    rules.push(new RegExp(String.raw`\btrain(?:ed|ing)? (?:with|using) (?:the )?(${optimizers})\b`, 'gi'));
  }
  for (const rule of rules) {
    for (const match of text.matchAll(rule)) {
      const prior = text.slice(Math.max(0, match.index - 110), match.index);
      // A throughput benchmark often uses a different batch size.
      if (paper && key === 'batch_size' && /^ *tokens\b/i.test(text.slice(match.index+match[0].length))) continue;
      if (paper && key === 'batch_size' &&
          /(?:\b(?:throughput|latency|inference|measured on|speed comparison)\b|images\/s)[^.!?]*$/i.test(prior)) continue;
      if (paper && key === 'max_steps' && /\b(?:last|first|every|previous|initial) *$/i.test(prior)) continue;
      if (paper && key === 'epochs' && (/^epoch \d/i.test(match[0]) ||
          /(?:cycle length|warm[ -]?up) *(?:=|:|of|for)? *$/i.test(prior))) continue;
      if (paper && rule !== rules[0] && /\d *(?:to|or|[-–—]) *$/i.test(prior)) continue;
      const value = normalizedSetting(match[1], key);
      if (value === undefined || values.has(value)) continue;
      const start = Math.max(0, match.index - 45);
      const end = Math.min(match.index + match[0].length + 65, start + 175);
      values.set(value, paper ? text.slice(start, end).trim() : '');
      if (values.size > (paper ? maxValuesPerSetting : 1)) return values;
    }
  }
  return values;
}

function trainingSettings(body, config) {
  const settings = [], configs = [];
  let settingsTruncated = false;
  const code = config.replace(/(?:^|[ \t])(?:#|\/\/).*$/gm, '');
  for (const key of Object.keys(confLabels)) {
    const printed = configValues(body, key, true);
    if (!printed.size) continue;
    if (printed.size > maxValuesPerSetting) settingsTruncated = true;
    for (const [value, evidence] of [...printed].slice(0, maxValuesPerSetting)) {
      settings.push({key, value, evidence, ambiguous: printed.size > 1});
    }
    // Distinct schedules and multiple runs are useful to show but cannot
    // be mapped to a single config value without knowing which run it is.
    if (printed.size !== 1 || !code.trim()) continue;
    const supplied = configValues(code, key, false);
    if (supplied.size !== 1) continue;
    const [paper] = printed.keys(), [value] = supplied.keys();
    configs.push({ key, paper, code: value, mismatch: paper !== value });
  }
  // A batch measured in tokens must not be compared to a batch in samples.
  const tokenBatches=new Map();
  for(const m of body.matchAll(/\bbatch size (?:of |is )?(\d{1,9}(?:\.\d{1,5})?) *([KMB]?) tokens\b/gi)){
    const size=Number(m[1])*({'':1,K:1e3,M:1e6,B:1e9})[m[2].toUpperCase()];
    if(!Number.isSafeInteger(size)||size<=0)continue;
    if(!tokenBatches.has(size))tokenBatches.set(size,body.slice(Math.max(0,m.index-50),m.index+m[0].length+55));
    if(tokenBatches.size>maxValuesPerSetting){settingsTruncated=true;break;}
  }
  for(const [size,evidence] of [...tokenBatches].slice(0,maxValuesPerSetting)){
    settings.push({key:'tokens_per_batch',value:String(size),evidence,ambiguous:tokenBatches.size>1});
  }
  return {settings, configs, settingsTruncated};
}

// Check explicit Precision/Recall/F1 triples only. Averages need not obey the
// harmonic identity. Carry half a unit of the printed precision in both directions.
const averaged = /\b(?:macro|weighted|average(?:d|s)?|avg|mean|folds?|k[- ]?fold|\d+[- ]?fold|cross[- ]?validation|\d+ (?:runs?|seeds?)|std(?:dev)?)\b|±|平均|加权|宏平均|交叉验证/i;
const number = String.raw`(?:\d{1,3}(?:\.\d{1,10})?|\.\d{1,10})[ \t]*%?`;
const label = String.raw`(?:precision|recall|p|r|f[ -]?1(?:[ -]?score)?|精确率|召回率)`;
const headerCell = new RegExp('^' + label + '$', 'i');
const numericCell = new RegExp('^' + number + '$');
const pair = new RegExp(String.raw`(?<!\w)(${label})\s*(?:[:=：|]|of\b|is\b|为)?\s*(${number})(?!\w|\.\d)`, 'gi');
const metricKey = name => /^(p|精)/i.test(name) ? 'p' : /^(r|召)/i.test(name) ? 'r' : 'f';
const harmonic = (p, r) => p + r ? (2 * p * r) / (p + r) : 0;
function compareTriple(values, evidence) {
  const input = ['p', 'r', 'f'].map(k => values[k]?.replace(/\s/g, ''));
  if (input.some(v => !v)) return null;
  const percent = input.some(v => v.endsWith('%'));
  if (percent && !input.every(v => v.endsWith('%'))) return null;
  const nums = input.map(v => Number.parseFloat(v));
  const scale = percent || nums.every(v => v > 1) ? 100 : 1;
  if (nums.some(v => v > scale || !Number.isFinite(v))) return null;
  const [p, r, f] = input.map((v, i) => {
    const decimals = v.replace('%', '').split('.')[1]?.length ?? 0;
    const value = nums[i] / scale, delta = 0.5 * 10 ** -decimals / scale;
    return { value, low: Math.max(0, value - delta), high: Math.min(1, value + delta) };
  });
  if (p.value + r.value === 0) return null;
  return {
    evidence: compact(evidence).slice(0, 200), expected: harmonic(p.value, r.value), reported: f.value,
    mismatch: f.high + 1e-10 < harmonic(p.low, r.low) || f.low - 1e-10 > harmonic(p.high, r.high),
  };
}

function metricChecks(body) {
  const metrics = [];
  let metricsSkipped = 0;
  let table;
  const push = (values, evidence, ambiguous) => {
    const metric = ambiguous ? null : compareTriple(values, evidence);
    if (metric) metrics.push(metric);
    else metricsSkipped++;
  };
  const lines = body.split(/\n|(?<=[.!?。])(?=\s+[A-Z])/);
  for (let i = 0; i < lines.length; i++) {
    if (metrics.length >= maxMetrics) return { metrics, metricsSkipped, metricsTruncated: true };
    const line = lines[i].trim();
    if (!line || /^\|?[\s:|-]+$/.test(line)) continue;
    if (line.length > 2000) { table = null; continue; }
    const cells = line.split(/[\s,|/]+/).filter(Boolean);
    const headers = cells.slice(-3);
    if (headers.length === 3 && headers.every(s => headerCell.test(s))
        && new Set(headers.map(metricKey)).size === 3) {
      table = { header: line, keys: headers.map(metricKey), count: cells.length,
        averaged: averaged.test(line) || averaged.test(lines[i - 1] ?? '') };
      continue;
    }
    if (table && cells.length === table.count && cells.slice(-3).every(s => numericCell.test(s))) {
      const entries = table.keys.map((key, index) => [key, cells.at(index - 3)]);
      push(Object.fromEntries(entries), table.header + ' | ' + line, table.averaged || averaged.test(line));
      continue;
    }
    table = null;
    if (!/\bf[ -]?1|precision|精确率|recall|召回率|\b[pr]\s*[:=|]/i.test(line)) continue;
    let evidence = line;
    const matches = [...line.matchAll(pair)];
    // A vertical list of three individually labelled values is common in PDFs.
    if (matches.length === 1 && line.length < 65 && i + 2 < lines.length) {
      const next = lines.slice(i + 1, i + 3);
      if (next.every(s => s.length < 65 && [...s.matchAll(pair)].length === 1)) {
        evidence += ' ' + next.join(' ');
        matches.push(...next.flatMap(s => [...s.matchAll(pair)]));
      }
    }
    const values = Object.fromEntries(matches.map(([, key, value]) => [metricKey(key), value]));
    if (Object.keys(values).length !== 3) continue;
    push(values, evidence, matches.length !== 3 || averaged.test(evidence) || evidence.length > 200);
    if (evidence !== line) i += 2;
  }
  return { metrics, metricsSkipped, metricsTruncated: false };
}

// Keep a few searchable passages even where no arithmetic check is possible.
// A mention alone must never count as a computed consistency result.
const scoreToken = '(?:\\d{1,3}(?:\\.\\d{1,6})?|\\.\\d{1,6})';
const metricName = '(?:(?:bbox |mask )?AP(?:50|75)?|mAP|mIoU|(?:top[- ]?[15] )?(?:accuracy|acc)|precision|recall|F1(?:[- ]score)?|perplexity|BLEU|ROUGE-[12L]|NLL|AUROC|AUC)';
function observations(prose) {
  const named = new RegExp('\\b('+metricName+')\\b(?: (?:of|is|was|reaches)| *[:=])? ('+scoreToken+'%?)(?![\\w%]|\\.\\d)', 'ig');
  const leading = new RegExp('(?<![\\w.+-])('+scoreToken+'%?) ('+metricName+')\\b', 'ig');
  const found = new Map();
  for (const pattern of [named, leading]) {
    for (const m of prose.matchAll(pattern)) {
      const label = m[pattern === named ? 1 : 2], value = m[pattern === named ? 2 : 1];
      if (/^map$/i.test(label) && label!=='mAP' && label!=='MAP') continue;
      const prior = prose.slice(Math.max(0,m.index-45),m.index);
      if (/(?:\bby|gain of|increase of|decrease of|improvement of|improve[ds]?|±) $|[∼≈~]$/i.test(prior)) continue;
      if (/^ (?:\d|improvement|gain|drop|increase|decrease)/i.test(prose.slice(m.index+m[0].length,m.index+m[0].length+14))) continue;
      if (!/^(?:perplexity|nll)$/i.test(label) && Number.parseFloat(value)>100) continue;
      const key = label.toLowerCase();
      if (!found.has(key)) found.set(key, {label, value, evidence: (prior + prose.slice(m.index,m.index+m[0].length+75)).trim()});
      if (found.size === 10) return [...found.values()];
    }
  }
  return [...found.values()];
}

// Only compare explicit absolute changes. The allowed discrepancy is the sum
// of half a unit of each printed value's last digit, including the change.
function difference(label, start, end, change, evidence) {
  const from = Number(start), to = Number(end), reported = Number(change);
  // Fractional values could use 0–1 scale while the gain uses 0–100 points.
  if (Math.max(from,to,reported) > 100 || Math.min(from,to) <= 1) return;
  const expected = Number((to-from).toFixed(6));
  const tolerance = [start,end,change].reduce((s,n)=>s+0.5*10**-(n.split('.')[1]?.length || 0),0);
  return {label, from, to, expected, reported, mismatch: Math.abs(expected-reported)>tolerance+1e-10, evidence};
}

// A comparison must match two unambiguous rows of a single table. Accept
// only a model name, optional resource columns and ONE named score.
function tableScores(body) {
  const scores = new Map();
  let table;
  const lines = body.split('\n');
  for (let i=0; i<lines.length; i++) {
    const raw = lines[i];
    if (raw.length > 300) { table = null; continue; }
    const line = compact(raw.replace(/\|/g,' '));
    if (!line || /^[-: ]+$/.test(line)) continue;
    const header = /^(?:method|model|backbone) (?:#?params?\.? )?(?:FLOPs )?(mIoU|mAP|AP|BLEU|F1)$/i.exec(line);
    if (header) {
      table = {header:line, label:header[1].toLowerCase(), columns:line.split(' ').length};
      continue;
    }
    if (!table) continue;
    const cells = line.split(' '), name = cells[0], value = cells.at(-1);
    // A superscript footnote can split a row into separate lines in a PDF.
    // Ignore that row without shifting an adjacent score to another model.
    if (cells.length===1 && /^[†‡]$/.test(lines[i+1]?.trim()) && /^[-\d]/.test(lines[i+2]?.trim())) {
      i+=2;
      continue;
    }
    if (cells.length !== table.columns || !/^[a-z][\w.-]{0,40}$/i.test(name) ||
        !cells.slice(1,-1).every(c=>/^(?:-|\d+(?:\.\d+)?[KMGT]?)$/i.test(c)) ||
        !/^\d{1,3}(?:\.\d{1,6})?$/.test(value)) { table=null; continue; }
    const key = table.label + '/' + name;
    scores.set(key, scores.has(key) ? null : {table, line, value});
  }
  return scores;
}

function deltaChecks(body, prose) {
  const deltas = [];
  const add = (...args) => {
    const result = difference(...args);
    if (result) deltas.push(result);
  };
  const metric = '(mIoU|mAP|AP|BLEU|F1)', n = '('+scoreToken+')';
  const direct = new RegExp('\\b'+metric+'(?: at IoU ?= ?0\\.\\d+)? (?:is|was|of) '+n+', (?:but |and )?[\\w -]{1,50} (?:improves?|increases?) (?:this (?:number|value|score) )?by '+n+' to '+n+' \\1\\b','ig');
  const fromTo = new RegExp('\\b'+metric+' (?:improved?|improves|increased?|increases|rises|rose|grew) from '+n+' to '+n+'(?:,? (?:by|an? (?:absolute )?(?:gain|increase|improvement) of)) '+n+' (?:points?|\\1)\\b','ig');
  for (const pattern of [direct, fromTo]) {
    for (const [excerpt,label,start,x,y] of prose.matchAll(pattern)) {
      add(label,start,pattern===direct?y:x,pattern===direct?x:y,excerpt);
      if (deltas.length>maxMetrics) return deltas;
    }
  }
  const scores = tableScores(body);
  if (!scores.size) return deltas;
  const claim = new RegExp('\\b(?:(?:in|for) (?:the )?(tiny|small|base|large)(?:[- ]size)? (?:models|variants), )?([a-z][\\w.-]{0,40}) (?:outperforms|surpasses|beats) ([a-z][\\w.-]{0,40}) by '+n+' '+metric+'\\b(?:(?: and [\\d.]+[KMGT] FLOPs)?,? and ([a-z][\\w.-]{0,40}) by '+n+' \\5\\b)?','ig');
  for (const [excerpt,size,winner,first,gain,label,second,extra] of prose.matchAll(claim)) {
    const variant = size ? '-' + size[0].toUpperCase() : '';
    const row = name => scores.get(label.toLowerCase() + '/' + name + variant);
    const end = row(winner);
    if (!end) continue;
    for (const [name,change] of [[first,gain],[second,extra]]) {
      if (!name || winner===name) continue;
      const start = row(name);
      if (!start || start.table!==end.table) continue;
      add(label+' · '+name+variant+' → '+winner+variant,start.value,end.value,change,
        [excerpt,end.table.header,start.line,end.line].join(' | '));
      if (deltas.length>maxMetrics) return deltas;
    }
  }
  return deltas;
}

export function analyzeText({ text, title, abstract, configText } = {}) {
  const source = asText(text).trim() || [asText(title), asText(abstract)].join('\n');
  const raw = source.slice(0, maxText).replace(/\r\n?/g, '\n').replace(/\u2212/g, '-');
  const { body, ...records } = parts(raw);
  const clean = body.replace(/\*\*/g, '');
  const prose = compact(clean);
  const training = trainingSettings(prose, asText(configText).slice(0, maxConfig));
  const signals = Object.keys(indicators).map(key => findEvidence(prose, key));
  const setup = signals.find(item => item.key === 'setup');
  if (training.settings.length) setup.evidence = training.settings[0].evidence;
  const deltas = deltaChecks(clean,prose);
  const checks = metricChecks(clean);
  return {
    ...records,
    signals,
    ...checks,
    metricsTruncated: checks.metricsTruncated || deltas.length>maxMetrics,
    // Tables in appendices can follow a bibliography without a new heading.
    // Require a multi-line schema and explicit caption even in this case.
    averages: checkAverages(raw.replace(/\*\*/g,'')),
    observations: observations(prose),
    deltas: deltas.slice(0,maxMetrics),
    ...training,
    truncated: source.length > maxText || asText(configText).length > maxConfig,
  };
}
