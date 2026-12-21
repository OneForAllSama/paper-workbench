import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {indexPdfTextPage} from '../shared/pdf-text.mjs';

function asModule(path, imports) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions:{module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022},
  }).outputText;
  for (const [id, url] of Object.entries(imports)) code = code.replaceAll(id, url);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const shared = {'../shared/pdf-text.mjs':import.meta.resolve('../shared/pdf-text.mjs')};
const literalUrl = asModule('../src/pdf-search.ts', shared);
const {searchPdfText} = await import(literalUrl);
const {searchPdfBilingual} = await import(asModule('../src/pdf-bilingual.ts', {
  ...shared, './pdf-search':literalUrl,
  '../shared/bilingual-search.mjs':import.meta.resolve('../shared/bilingual-search.mjs'),
}));
const makeIndex = (...texts) => ({pages:texts.map((text, i)=>indexPdfTextPage(
  typeof text === 'string' ? [{str:text}] : text, i + 1,
)), indexed:texts.length, pageCount:texts.length, failedPages:[]});

test('mixed PDF queries rank pages covering both concepts, literal phrases come first', () => {
  const index = makeIndex('Fine-tuning only.', 'Fine-tuning and linear probing.', '微调 linear probing');
  const {matches,hints} = searchPdfBilingual(index, '微调 linear probing');
  assert.ok(hints.some(h=>h.includes('微调')));
  assert.deepEqual(matches.map(m=>m.page), [3,2,2,1]);
  assert.equal(matches[0].query,'微调 linear probing');
  assert.deepEqual(matches[0].ranges, [{itemIndex:0,start:0,end:17}]);
  assert.deepEqual(matches.map(m=>m.index),[0,1,2,3]);
  assert.ok(matches.every(m=>m.total===matches.length));
  assert.equal(new Set(matches.map(m=>m.key)).size, matches.length);
});

test('English and Chinese map in both directions without widening exact citation matching', () => {
  const index = makeIndex('The encoder reads only visible patches.', '图像编码器只读可见部分。', 'autoencoder');
  assert.deepEqual(searchPdfBilingual(index,'编码器').matches.map(m=>m.page), [2,1]);
  assert.deepEqual(searchPdfBilingual(index,'encoder').matches.map(m=>m.page), [1,2]);
  assert.deepEqual(searchPdfText(index,'编码器').matches.map(m=>m.page), [2]);
  assert.equal(searchPdfText(makeIndex('encoder only'),'编码器').matches.length,0);
});

test('translated PDF spans use exact source offsets across ligatures and multiple text items', () => {
  const index=makeIndex([{str:'X ﬁne-'},{str:'tuning and ﬁne-tuning.'}]);
  const {matches}=searchPdfBilingual(index,'微调');
  assert.equal(matches.length,2);
  assert.deepEqual(matches[0].ranges,[{itemIndex:0,start:2,end:6},{itemIndex:1,start:0,end:6}]);
  assert.deepEqual(matches[1].ranges,[{itemIndex:1,start:11,end:21}]);
});

test('PDF expansions obey count limits, suppress duplicate literal hits and preserve unsupported names', () => {
  const index=makeIndex('Encoder encoder encoder.', '编码器');
  const limited=searchPdfBilingual(index, '编码器', 2);
  assert.deepEqual(limited.matches.map(m=>m.page),[2,1]);
  assert.equal(limited.truncated,true);
  assert.equal(searchPdfBilingual(index,'编码器').matches.length,4);
  assert.equal(searchPdfBilingual(index,'  ').matches.length,0);
  assert.equal(searchPdfBilingual(index,'NeverSeenName').matches.length,0);
});

test('mixed lookup respects numeric boundaries and detects overflow beyond a whole phrase', () => {
  const numbers=makeIndex('93.2%, −3.2%, 3.2%, and 13.2%.');
  const {matches}=searchPdfBilingual(numbers, '3.2%');
  assert.deepEqual(matches.map(m=>m.ranges), [[{itemIndex:0,start:14,end:18}]]);
  const phrase=searchPdfBilingual(makeIndex('微调 linear probing and fine-tuning.'), '微调 linear probing', 1);
  assert.equal(phrase.matches.length,1);
  assert.equal(phrase.truncated,true);
});
