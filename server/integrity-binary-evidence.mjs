import { checkBinary } from './integrity-experiment.mjs';

// Only accept a self-contained, labelled statement. Never assemble a test set
// from a methods section and scores found in a separate table or paragraph.
const testSet = /\b(?:binary (?:classification )?)?(?:test set|testset|test cohort|test split)\b|(?:二分类)?测试集/i;
const ambiguous = /\b(?:cross[- ]?validation|(?:\w+[- ]?)?folds?|averag(?:e[ds]?|ing)|means?|macro|micro|weighted|seeds?|runs?|repeats?|multiclass|multi[- ]label|std|confidence interval)\b|±|交叉验证|平均|多次|多组|多分类|加权|置信区间|多折/i;
const counts = /(\d{1,6}) *(?:个|例)? *(positives?\b|negatives?\b|正例|负例|正样本|负样本|阳性|阴性)|(positives?\b|negatives?\b|正例|负例|正样本|负样本|阳性|阴性|\b[pn]\b) *(?:samples?|cases?|数)? *[:=：为] *(\d{1,6})/gi;
const scoreLabel = /(?:\b(?:accuracy|acc|sensitivity|sens|specificity|spec)\b|准确率|敏感度|灵敏度|特异度|特异性)/i;
const labelledScore = new RegExp('(' + scoreLabel.source + ') *(?:of|was|is|[:=：为])? *((?:\\d{1,3}(?:\\.\\d{1,8})?|\\.\\d{1,8}) *[%％]?)', 'gi');
const connectors = /\b(?:(?:the|our)(?: model)?|on|in|for|single|held[- ]out|independent|binary|classification|with|of|had|has|included|contained|comprised|consisted|and|samples?|cases?|patients?|examples?|we|achieved|obtained|reported|yielded)\b|在|上|中|共|有|包含|含|个|例|样本|和|及|与|模型|达到|的|为|[()（），,。.;；、:：\s]/gi;

function extract(statement) {
  const values = {};
  let precision, percent, invalid = false;
  const binary = /\bbinary\b|二分类/i.test(statement);
  const rest = statement.replace(testSet, ' ')
    .replace(counts, (_, before, suffix, prefix, after) => {
      const label = suffix || prefix;
      const key = /^(p|正|阳)/i.test(label) ? 'p' : 'n';
      if (key in values || (!binary && label.length === 1)) invalid = true;
      values[key] = Number(before || after);
      return ' ';
    })
    .replace(labelledScore, (_, label, raw) => {
      const key = /^(acc|准确)/i.test(label) ? 'acc' : /^(sens|敏感|灵敏)/i.test(label) ? 'sens' : 'spec';
      const isPercent = /[%％]$/.test(raw);
      const number = raw.replace(/[\s%％]/g, '');
      const digits = number.split('.')[1]?.length ?? 0;
      // mlscorecheck has a single tolerance. Do not silently widen it for
      // mixed units or different reporting precisions.
      if (key in values || (percent !== undefined && percent !== isPercent) ||
          (precision !== undefined && precision !== digits)) invalid = true;
      percent = isPercent;
      precision = digits;
      values[key] = Number(number) / (isPercent ? 100 : 1);
      return ' ';
    });
  if (invalid || Object.keys(values).length !== 5 || rest.replace(connectors, '') ||
      !values.p || !values.n || values.p + values.n > 1_000_000 ||
      Math.max(values.acc, values.sens, values.spec) > 1 || (!percent && !precision)) return;
  values.eps = 0.5 / (10 ** precision * (percent ? 100 : 1));
  return values;
}

export async function checkReportedBinary(text, signal, check = checkBinary) {
  signal?.throwIfAborted();
  if (typeof text !== 'string' || text.length > 600_000 || !testSet.test(text)) return;
  const body = text.split(/^[ \t]*(?:#{1,4}\s*)?(?:\d+[.)]?\s+)?(?:references|bibliography|参考文献)\s*[:：]?\s*$/im, 1)[0];
  let found;
  for (const paragraph of body.split(/\n[ \t]*\n|\[p\.\d+\]/)) {
    if (!testSet.test(paragraph)) continue;
    const sentences = paragraph.replace(/\s+/g, ' ').trim().split(/(?<=\.) +|(?<=[。！？!?])/);
    for (const [i, sentence] of sentences.entries()) {
      if (sentence.length > 420 || !testSet.test(sentence)) continue;
      const next = sentences[i + 1] || '';
      // Permit an immediately following list of metrics only if the first
      // sentence contains the class counts and no scores.
      const separate = !scoreLabel.test(sentence) && !!next;
      const evidence = separate ? sentence + ' ' + next : sentence;
      if (evidence.length > 420 || ambiguous.test(evidence)) continue;
      const context = (sentences[i - 1] || '').slice(-250) + ' ' +
        (sentences[i + (separate ? 2 : 1)] || '').slice(0, 250);
      if (ambiguous.test(context) || scoreLabel.test(context) || testSet.test(context)) continue;
      const values = extract(evidence);
      if (!values) continue;
      if (found) return;
      found = { values, evidence };
    }
  }
  if (!found) return;
  try {
    const result = await check({ ...found.values, signal });
    signal?.throwIfAborted();
    if (result?.status === 'ok' && typeof result.inconsistent === 'boolean')
      return { ...found, status: 'ok', inconsistent: result.inconsistent };
  } catch {
    signal?.throwIfAborted();
  }
  return { ...found, status: 'unavailable' };
}
