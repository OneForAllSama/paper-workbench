import {normalizeWithOffsets,numberToken} from './pdf-text.mjs';

// One row = one concept. Only its first two names appear in the UI. Aliases
// extend recall but repeating aliases never increases a passage's score.
const concepts = [
  ['编码器','encoder','encoders'],
  ['解码器','decoder','decoders'],
  ['自编码器','autoencoder','自编码机','autoencoders','auto-encoder'],
  ['图块','patches','图像块','图像补丁','图像分块','patch','image patches','image patch'],
  ['像素','pixels','像素点','pixel'],
  ['掩码标记','mask tokens','掩码符号','遮挡标记','遮挡符号','掩码令牌','mask token'],
  ['遮挡率','masking ratio','遮挡比例','遮盖比例','掩码率','掩码比例','遮蔽率','遮蔽比例','遮挡比','遮住多少','mask ratio','masking ratios','masking rate'],
  ['遮挡','masking','遮住','遮蔽','掩码','masked','mask'],
  ['重建','reconstruction','还原图像','恢复原图','reconstruct','reconstructs','reconstructed','reconstructing'],
  ['预训练','pre-training','预训','pre-trained','pretrain','pretrained','pretraining'],
  ['微调','fine-tuning','精调','fine-tune','fine-tuned','fine-tunes','finetune','finetuning','finetuned'],
  ['线性探测','linear probing','线性探针','线性评估','线性分类评估','linear probe','linear evaluation'],
  ['横轴','x-axis','横坐标','水平轴','横着的坐标','x-axes','horizontal axis'],
  ['纵轴','y-axis','纵坐标','垂直轴','竖轴','竖着的坐标','y-axes','vertical axis'],
  ['验证准确率','validation accuracy','验证集准确率','验证精度','验证集精度','validation set accuracy'],
  ['验证集','validation set','validation data','validation'],
  ['测试集','test set','测试数据','test data'],
  ['训练集','training set','训练数据','training data'],
  ['准确率','accuracy','正确率','准确度','accuracies'],
  ['精确率','precision','查准率'],
  ['召回率','recall','查全率'],
  ['指标','metrics','评测指标','metric','evaluation metrics'],
  ['基线','baseline','基准模型','baselines'],
  ['消融实验','ablation study','消融','消融研究','ablation','ablation studies','ablation experiments'],
  ['学习率','learning rate','learning rates'],
  ['批大小','batch size','批次大小','批量大小','batch sizes'],
  ['超参数','hyperparameters','超参','hyperparameter'],
  ['参数','parameters','参数量','parameter'],
  ['损失函数','loss function','损失','loss','losses'],
  ['数据集','dataset','数据集合','datasets','data set','data sets'],
  ['注意力','attention','注意力机制','attention mechanism'],
  ['神经网络','neural network','neural networks'],
  ['深度学习','deep learning'],
  ['机器学习','machine learning'],
  ['自监督学习','self-supervised learning','自监督','self-supervised'],
  ['监督学习','supervised learning','有监督学习'],
  ['强化学习','reinforcement learning'],
  ['大语言模型','large language model','大型语言模型','大模型','large language models','llm','llms'],
  ['图像分类','image classification'],
  ['目标检测','object detection','物体检测'],
  ['语义分割','semantic segmentation'],
  ['随机','random','randomly','randomized'],
  ['速度','speed','运行速度'],
  ['加速','speedup','提速','speed-up','acceleration'],
  ['统计','statistics','统计学','statistical'],
  ['标准差','standard deviation','standard deviations'],
  ['均方误差','mean squared error','mse'],
  ['消耗时间','elapsed time','耗时','运行时间','runtime','running time'],
  ['训练耗时','training time','训练时间','训练时长'],
  ['方差','variance'],
  ['平均值','mean','均值','average'],
  ['误差','error','errors'],
  ['性能','performance'],
  ['推理','inference'],
  ['效率','efficiency'],
  ['检索','retrieval','retrieve','retrieving'],
  ['证据','evidence'],
  ['消融分析','ablation analysis'],
  ['对照组','control group','control groups'],
  ['对比学习','contrastive learning'],
  ['多模态','multimodal','multi-modal'],
  ['自然语言处理','natural language processing','nlp'],
  ['计算机视觉','computer vision'],
  ['显著性','significance','显著','统计显著性','significant','statistically significant','statistical significance'],
  ['p 值','p-value','p值','p-values'],
  ['置信区间','confidence interval','置信','confidence','confidence intervals'],
  ['上界','upper bound','上限','upper bounds','bound'],
  ['采样','sampling','抽样','样本','sample','samples','sampled','draws'],
  ['覆盖','coverage','覆盖率','pass'],
  ['局限','limitations','限制','局限性','不足','limitation','caveat','caveats'],
  ['遗忘','forgetting'],
  ['迁移','transfer','迁移学习','transfer learning'],
  ['计算量','computation','算力','计算开销','计算成本','compute','computational cost','flops'],
  ['方法','method','方法论','methods','approach','approaches','methodology'],
  ['复现','reproducibility','可复现性','replication','reproduce'],
  ['摘要','abstract'],
  ['结论','conclusion','结论部分','conclusions'],
  ['实验结果','experimental results','实验结论','experimental findings'],
];

const stop = new Set(('the and for from with that this what which does have only paper page about please explain ' +
  'are was were who why how when where is of to it in on at an by as do did has can could would should be ' +
  'these those its our you your find show me tell 请问 什么 为什么 哪个 哪些 如何 怎么 多少 是否 这个 这些 ' +
  '哪种 介绍 一下 解释 请 论文 文中').split(' '));
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[\u2010-\u2015\u2212]/g,'-').replace(/\u00ad/g,'')
  .replace(/(?<=\p{L})-\s*\n\s*(?=\p{L})/gu, '');
const key = alias => alias.replace(/[-\s_]+/g, '');
const aliasPattern = alias => {
  const body = escape(alias).replace(/[- ]+/g, '[-\\s_]*');
  // Latin words adjacent to Chinese characters are independent words.
  return (/^[a-z0-9]/.test(alias) ? '(?<![a-z0-9])' : '') + body +
    (/[a-z0-9]$/.test(alias) ? '(?![a-z0-9])' : '');
};
const alternatives = names => [...names].sort((a,b)=>b.length-a.length).map(aliasPattern).join('|');
const lookup = new Map(concepts.flatMap(row => row.map(alias=>[key(alias),row])));
const dictionary = new RegExp('(?:(?:(?<![a-z0-9])(?:figure|fig\\.?|table)|图|表)\\s*\\d+[a-z]?(?![a-z0-9]|\\.\\d))|' +
  alternatives(concepts.flat()),'gu');

const tokenPattern = new RegExp(numberToken.source + String.raw`|[\p{Script=Han}]+|[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*|[\p{L}]+`, 'gu');
// Bilingual search tolerates thousands grouping and PDF spacing. Citations
// still require the literal source spelling, including signs and precision.
const numericKey = value => value.replace(/[,\s]/g,'');

function* occurrences(text, group) {
  if (group.numeric) {
    for (const match of text.matchAll(numberToken)) {
      if (numericKey(match[0]) === group.numeric) yield match;
    }
  } else yield* text.matchAll(group.re);
}

function queryGroups(input) {
  const query = fold(String(input ?? '').slice(0,16000));
  const groups = new Map();
  function add(id, word, pattern, hint) {
    if (word.length>200 || groups.size>=100) return;
    if (!groups.has(id)) groups.set(id,{re:new RegExp(pattern,'gu'),hint,originals:new Set()});
    groups.get(id).originals.add(key(word));
  }
  function literals(text) {
    const tokens = text.match(tokenPattern) || [];
    for (const token of tokens) {
      if (groups.size>=100) break;
      const word=token.replace(/\s+/g,'');
      if (!word || word.length>200 || stop.has(word)) continue;
      if (/^[+±.\d-]/.test(word)) {
        const numeric=numericKey(word);
        if (!groups.has(numeric)) groups.set(numeric,{numeric,originals:new Set()});
        groups.get(numeric).originals.add(key(word));
      }
      else if (word.length>1) add(word,word,aliasPattern(word));
    }
  }
  let from=0;
  for (const match of query.matchAll(dictionary)) {
    if (groups.size>=100) break;
    literals(query.slice(from,match.index));
    const word=match[0], row=lookup.get(key(word));
    if (row) add(row[0],word,alternatives(row),row[0]+' / '+row[1]);
    else {
      const id=word.match(/\d+[a-z]?$/)?.[0];
      if (id) {
        const table=/^(?:table|表)/.test(word);
        const hint=(table?'表 ':'图 ')+id+' / '+(table?'Table ':'Figure ')+id;
        const prefix=table?'(?:表|(?<![a-z0-9])table)':'(?:图|(?<![a-z0-9])(?:figure|fig\\.?))';
        add(hint,word,prefix+'\\s*'+id+'(?![a-z0-9]|\\.\\d)',hint);
      }
    }
    from=match.index+word.length;
  }
  if (groups.size<100) literals(query.slice(from));
  return [...groups.values()];
}

export function bilingualHints(query) {
  return queryGroups(query).flatMap(g=>g.hint?[g.hint]:[]);
}

export function prepareBilingualSearch(query) {
  const groups=queryGroups(query);
  const hints=groups.flatMap(g=>g.hint?[g.hint]:[]);
  // For ranking, one vote per concept. An exact query form wins close ties.
  function hits(source) {
    const text=fold(source), results=[];
    groups.forEach((entry,group)=>{
      const {originals}=entry;
      const match=occurrences(text,entry).next().value;
      if (match) results.push({group,at:match.index,weight:originals.has(key(match[0]))?1.15:1});
    });
    return results;
  }
  function matches(source,limit=Infinity) {
    if (!groups.length || !source || limit<=0) return [];
    // PDF search normally passes pre-normalized pages. Preserve original UTF-16
    // offsets when matching the raw source, e.g. across a ligature or wrap.
    const folded=fold(source);
    const index=folded===source.toLowerCase()?null:normalizeWithOffsets(source);
    const text=index?index.text.replace(/\u2212/g,'-'):folded;
    const spans=[];
    for (const entry of groups) {
      let count=0;
      for (const match of occurrences(text,entry)) {
        const end=match.index+match[0].length;
        spans.push({start:index?index.starts[match.index]:match.index,end:index?index.ends[end-1]:end});
        if (++count>=limit) break;
      }
    }
    spans.sort((a,b)=>a.start-b.start||b.end-a.end);
    const results=[];
    for (const {start,end} of spans) {
      if (start<(results.at(-1)?.end??0)) continue;
      results.push({start,end,text:source.slice(start,end)});
      if (results.length>=limit) break;
    }
    return results;
  }
  return {hints,hits,matches,score:text=>hits(text).reduce((n,m)=>n+m.weight,0)};
}
