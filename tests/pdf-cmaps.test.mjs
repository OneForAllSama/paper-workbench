import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PDFDocument, PDFHexString, PDFString, PDFName} from 'pdf-lib';
import {Ingestor} from '../server/ingest.mjs';
import {readPdfSourcePages} from '../server/pdf-text-source.mjs';
import {LocalCMapReader} from '../server/pdf-cmaps.mjs';
import {groundCitations} from '../server/citation-grounding.mjs';

// A predefined Chinese encoding without an embedded ToUnicode map forces
// both PDF readers to consult the installed PDF.js character maps.
async function chinesePdf(sentence) {
  const pdf=await PDFDocument.create();
  const page=pdf.addPage([720,480]);
  const context=pdf.context;
  const descriptor=context.register(context.obj({
    Type:'FontDescriptor',FontName:'STSong-Light',Flags:4,
    FontBBox:[-25,-254,1000,880],ItalicAngle:0,Ascent:880,Descent:-120,CapHeight:880,StemV:80,
  }));
  const cidFont=context.register(context.obj({
    FontDescriptor:descriptor,
    Type:'Font', Subtype:'CIDFontType0', BaseFont:'STSong-Light',
    CIDSystemInfo:{Registry:PDFString.of('Adobe'),Ordering:PDFString.of('GB1'),Supplement:4},
  }));
  const font=context.register(context.obj({
    Type:'Font',Subtype:'Type0',BaseFont:'STSong-Light',
    Encoding:'UniGB-UCS2-H',DescendantFonts:[cidFont],
  }));
  page.node.setFontDictionary(PDFName.of('F1'),font);
  const hex=Buffer.from(sentence,'utf16le').swap16().toString('hex');
  const stream=context.stream('BT /F1 12 Tf 40 410 Td '+PDFHexString.of(hex).toString()+' Tj ET');
  page.node.addContentStream(context.register(stream));
  return Buffer.from(await pdf.save({useObjectStreams:false}));
}

test('Chinese text survives import, page extraction and local citation matching without a ToUnicode map',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pw-chinese-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sentence='本文使用中文论文作为示例，验证导入文献之后可以读取原始段落，并在核对引用时找到准确的原文位置。';
  const paper=await new Ingestor(dir).upload(await chinesePdf(sentence),'chinese.pdf');
  assert.ok(paper.text.includes(sentence));
  const source=await readPdfSourcePages(paper,dir,[1]);
  assert.ok(source.pages[0].text.includes(sentence));
  const result=await groundCitations('[样例](#page=1 "'+sentence+'")',source);
  assert.equal(result.stats.matched,1);
});

test('the PDF import reader only accepts bundled character map names',async()=>{
  const reader=new LocalCMapReader();
  const map=await reader.fetch({name:'UniGB-UCS2-H'});
  assert.ok(map.cMapData.byteLength>0);
  for(const name of ['../other','/tmp/test','a.b','',null]){
    await assert.rejects(reader.fetch({name}),/Invalid PDF character map/);
  }
});
