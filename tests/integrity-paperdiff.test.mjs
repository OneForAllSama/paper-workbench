import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { hasPaperdiff, checkPaperdiff } from '../server/integrity-paperdiff.mjs';

const bin = 'PAPER_WORKBENCH_PAPERDIFF_BIN';
const original = process.env[bin];
const fixture = {pdfBytes:Buffer.from('%PDF-test'),configText:'lr: 5e-7'};
function restore() {
  if (original === undefined) delete process.env[bin];
  else process.env[bin] = original;
}

test('paperdiff is optional and does not resolve untrusted command lines or URLs', async t => {
  t.after(restore);
  delete process.env[bin];
  assert.equal(hasPaperdiff(), false);
  assert.deepEqual(await checkPaperdiff(fixture), {status:'disabled'});
  for (const invalid of ['paperdiff','./paperdiff','https://example.com/paperdiff','/bin/sh -c paperdiff']) {
    process.env[bin] = invalid;
    assert.equal(hasPaperdiff(), false);
    assert.deepEqual(await checkPaperdiff(fixture), {status:'unavailable'});
  }
});

test('paperdiff isolates private input, rejects invalid outputs, and removes all artifacts', {skip:process.platform==='win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(),'paperdiff-tests-'));
  t.after(async()=>{ restore(); delete process.env.PW_TEST_DIFF_SECRET; await rm(root,{recursive:true,force:true}); });
  process.env.PW_TEST_DIFF_SECRET = 'private';
  process.env[bin] = join(root,'paperdiff');
  await writeFile(join(root,'paperdiff'), '#!/bin/sh\nexit 1\n', {mode:0o700});
  const mock = source => writeFile(join(root,'python'), '#!/bin/sh\n'+source, {mode:0o700});
  await mock(`
    [ "$#" = 4 ] && [ "$1" = -I ] && [ "$3" = -c ] || exit 1
    [ "$PATH" = "$HOME" ] && [ -z "$PW_TEST_DIFF_SECRET" ] || exit 1
    [ -f paper.pdf ] && [ -f input/config.yaml ] || exit 1
    echo "$HOME" > "$0.run"
    echo '{"match":3,"conflict":2}'
  `);
  assert.equal(hasPaperdiff(),true);
  for (const overrides of [{pdfBytes:Buffer.from('arxiv:0101.1111')},{configText:''},
    {configText:'abc: &alias\n  key: *alias'},{configText:'x'.repeat(24001)},{signal:AbortSignal.abort()}])
    assert.deepEqual(await checkPaperdiff({...fixture,...overrides}),{status:'unavailable'});
  const marker = join(root,'python.run');
  await assert.rejects(access(marker));
  const ok = await checkPaperdiff(fixture);
  assert.equal(ok.status,'ok');
  assert.deepEqual(ok.counts,{match:3,conflict:2,ambiguous:0,missingCode:0,missingPaper:0});
  assert.match(ok.detail,/一致 3 · 差异 2/);
  await assert.rejects(access((await readFile(marker,'utf8')).trim()));
  for (const output of ['{"conflict":-2}','{"match":"secret"}','{"secret":5}','not-json','x'.repeat(9000)]) {
    await mock("echo '"+output+"'\n");
    assert.deepEqual(await checkPaperdiff(fixture),{status:'unavailable'});
  }
});

test('installed standalone paperdiff detects a learning-rate mismatch without rerunning code', {skip:!original}, async()=>{
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('We train with a learning rate of 1e-6 and batch size of 64.',{x:35,y:420,size:11});
  const pdfBytes = await pdf.save();
  for (const [lr,pattern] of [['1e-6',/一致 2 · 差异 0/],['5e-7',/一致 1 · 差异 1/]]) {
    const result = await checkPaperdiff({pdfBytes,configText:'lr: '+lr+'\nbatch_size: 64'});
    assert.equal(result.status,'ok');
    assert.equal(result.counts.conflict,lr==='1e-6'?0:1);
    assert.match(result.detail,pattern);
  }
});
