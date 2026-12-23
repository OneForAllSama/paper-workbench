// End-to-end test through the actual workbench, without a user library or a model key.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { createApp } from '../server/index.mjs';

async function example() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  page.drawText('A synthetic study of statistical reporting', {x:42,y:742,size:18});
  page.drawText('Abstract\nA simulated comparison for testing a local PDF workflow.\n\n' +
    'Methods\nWe simulated two groups of 50 observations each. No participant data were collected.\n' +
    'We trained a classifier with a total batch size of 32.\n\n' +
    'Results\nA two-sided t-test indicated a difference, t(98) = 2.30, p = .024, d = 0.46.\n' +
    'Precision 90%, Recall 80%, F1 92%.\n\n' +
    'Discussion\nThe example contains deliberate numerical inconsistencies.', {x:42,y:699,size:12,lineHeight:18});
  const canvas = createCanvas(320,180), ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white'; ctx.fillRect(0,0,320,180);
  ctx.fillStyle = '#373799'; ctx.fillRect(0,0,90,180);
  ctx.fillStyle = '#cc1111'; ctx.fillRect(140,80,130,100);
  const image = await pdf.embedPng(canvas.toBuffer('image/png'));
  page.drawImage(image,{x:42,y:210,width:320,height:180});
  return pdf.save();
}

export async function verifyIntegrity({metacheck = false} = {}) {
  const dir = await mkdtemp(join(tmpdir(),'paper-workbench-check-'));
  let app, server;
  try {
    app = await createApp({dataDir:dir,searchOffline:true});
    server = app.listen(0,'127.0.0.1');
    await once(server,'listening');
    const root = 'http://127.0.0.1:' + server.address().port + '/api/integrity';
    async function call(path, body) {
      const response = await fetch(root+path, {redirect:'error', signal:AbortSignal.timeout(160000),
        ...(body && {method:'POST',body})});
      assert.equal(response.status,200,'Integrity route ' + path + ' returned HTTP ' + response.status);
      return response;
    }
    if (metacheck) {
      const caps = await (await call('')).json();
      assert.equal(caps.metacheck,true,'Metacheck must be healthy and use only local GROBID.');
    }
    const body = new FormData();
    body.append('file',new Blob([await example()],{type:'application/pdf'}),'synthetic.pdf');
    body.append('options',JSON.stringify({configText:'batch_size: 16',metacheck}));
    const result = await (await call('/file',body)).json();
    assert.equal(result.pdfSource,'file');
    assert.equal(result.pageCount,1);
    assert.equal(result.scope,'text');
    assert.ok(result.analysis.configs.some(c=>c.key==='batch_size' && c.paper==='32' && c.code==='16' && c.mismatch));
    assert.ok(result.analysis.metrics.some(m=>m.mismatch && Math.abs(m.expected-0.84706)<0.0001));
    const preview = result.figures?.previews?.[0];
    assert.ok(preview,'Missing figure preview');
    const png = await call('/images/'+preview.id);
    assert.equal(png.headers.get('content-type'),'image/png');
    assert.ok((await png.arrayBuffer()).byteLength>8);
    assert.equal(app.locals.store.data.papers.length,0);
    console.log('PASS · 1 page · batch 32 vs 16 · F1 84.71% vs 92% · PNG preview · no library import');
    if (metacheck) {
      assert.equal(result.metacheck?.status,'ok','No usable local statistical report.');
      const keys = result.metacheck.checks.filter(c=>c.detail?.trim()).map(c=>c.key);
      assert.ok(keys.length>0,'No Metacheck summaries returned');
      console.log('PASS · Metacheck · '+keys.join(', '));
    }
  } finally {
    if (server?.listening) await new Promise(resolve=>server.close(resolve));
    app?.locals.events.close();
    app?.locals.store.close();
    await rm(dir,{recursive:true,force:true});
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await verifyIntegrity();
}
