// A transparent checklist for trying the local API without sending a manuscript.
// These indicators only measure which kinds of information are mentioned.
const signals = [
  ['方法', /\b(?:introduce|propos\w*|design\w*|develop\w*|present\w*|framework|mechanism|algorithm|architecture|method|train\w*)\b|提出|构建|设计|训练|方法|框架|算法|架构/i],
  ['评测', /\b(?:evaluat\w*|benchmark\w*|dataset\w*|experiment\w*|corpus|corpora|pilot study)\b|评测|实验|评估|数据集|语料|基准/i],
  ['对照', /\b(?:compar\w*|baselines?|against|versus|outperform\w*|control group)\b|对照|比较|对比|基线|相比|优于/i],
  ['量化结果', /(?:\d(?:\.\d+)?\s*(?:%|％|pp\b|percentage points?|个百分点|倍)|(?:accuracy|f1|recall|precision|perplexity|bleu|准确率|召回率|精确率|困惑度)[^\d\n.。]{0,18}\d)/i],
  ['局限或消融', /\b(?:limitations?|ablati\w*|robust\w*|failure\w*|uncertaint\w*|confidence intervals?)\b|消融|稳健性|鲁棒性|局限|限制|失败案例|置信区间/i],
];

export function localReview({ title, abstract }) {
  const text = (title + '\n' + abstract).normalize('NFKC');
  const hits = signals.filter(([,pattern]) => pattern.test(text)).map(([label]) => label);
  return {
    score: hits.length / signals.length,
    reason: hits.length ? '匹配 ' + hits.length + '/5 项 · ' + hits.join('、') : '未匹配到五类关键词，建议人工核对',
  };
}
