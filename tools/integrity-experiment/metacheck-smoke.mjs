// End-to-end probe using only a generated paper. This never opens a user file.
import { PDFDocument } from 'pdf-lib';
import { metacheckReady, runMetacheck } from '../../server/integrity-experiment.mjs';

process.env.PAPER_WORKBENCH_METACHECK_URL ||= 'http://127.0.0.1:3838/api/check';
async function throughWorkbench(pdfBytes,port) {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port)>65535) throw Error('Expected a local workbench port.');
  const base = 'http://127.0.0.1:' + port + '/api/integrity';
  const caps = await fetch(base,{redirect:'error',signal:AbortSignal.timeout(5000)});
  if (!caps.ok || (await caps.json()).metacheck !== true) throw Error('Workbench does not advertise local Metacheck.');
  const body = new FormData();
  body.append('file',new Blob([pdfBytes],{type:'application/pdf'}),'synthetic.pdf');
  body.append('options',JSON.stringify({metacheck:true}));
  const response = await fetch(base+'/file',{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(150000)});
  if (!response.ok) throw Error('Workbench returned HTTP ' + response.status);
  const report = await response.json();
  if (report.pdfSource !== 'file' || report.scope !== 'text' || report.pageCount !== 1)
    throw Error('Workbench did not read the test PDF.');
  return report.metacheck;
}
if (!await metacheckReady()) {
  console.error('Metacheck is unavailable or lacks a verified local GROBID converter.');
  process.exitCode = 1;
} else {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600,780]);
  page.drawText('A synthetic example for checking statistical reporting', {x:42,y:715,size:18});
  page.drawText('Abstract\nThis paper is an artificial fixture. No participant data were collected.\n\n' +
    'Methods\nWe simulated two independent groups of 50 observations each.\n' +
    'The groups were compared using a two-sided t test.\n\n' +
    'Results\nWe observed a difference, t(98) = 2.30, p = .024, d = 0.46.\n\n' +
    'Discussion\nThe example serves only to exercise local PDF processing.', {x:42,y:665,size:12,lineHeight:18});
  const pdfBytes = await pdf.save();
  const result = process.argv[2] === '--workbench' ? await throughWorkbench(pdfBytes,process.argv[3]) : await runMetacheck({pdfBytes});
  if (result?.status !== 'ok' || !result.checks?.some(item=>item.detail?.trim())) {
    console.error('The local converter responded but no valid Metacheck module returned a result.');
    process.exitCode = 1;
  } else {
    console.log('Metacheck returned summaries for ' + result.checks.map(item=>item.key).join(', ') + '.');
  }
}
