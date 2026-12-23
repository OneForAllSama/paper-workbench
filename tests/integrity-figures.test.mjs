import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PDFDocument,rgb,pushGraphicsState,popGraphicsState} from 'pdf-lib';
import {createCanvas} from '@napi-rs/canvas';
import {checkFigures,figureCapabilities} from '../server/integrity-figures.mjs';

async function testPdf(){
  const pdf=await PDFDocument.create();
  const canvas=createCanvas(120,100),ctx=canvas.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,120,100);
  ctx.fillStyle='blue';ctx.fillRect(0,0,36,100);
  ctx.fillStyle='red';ctx.fillRect(70,50,20,20);
  const left=await pdf.embedPng(canvas.toBuffer('image/png'));
  const flip=createCanvas(120,100),g=flip.getContext('2d');
  g.translate(120,0);g.scale(-1,1);g.drawImage(canvas,0,0);
  const right=await pdf.embedPng(flip.toBuffer('image/png'));
  const page=pdf.addPage([300,160]);
  page.drawImage(left,{x:10,y:10,width:120,height:100});
  page.drawImage(right,{x:160,y:10,width:120,height:100});
  pdf.addPage([300,160]).drawImage(left,{x:10,y:10,width:120,height:100});
  return pdf.save();
}

test('embedded rasters include mirror and repeated placement, with no exposure of pixels',async()=>{
  const pdfBytes=await testPdf();
  const result=await checkFigures({pdfBytes});
  assert.equal(result.status,'ok');
  assert.equal(result.scanned,3);
  assert.equal(result.truncated,false);
  assert.equal(result.ai.status,'off');
  assert.equal(result.elies.status,'off');
  assert.deepEqual(result.duplicates,[
    {a:'p. 1 · #1',b:'p. 1 · #2',kind:'mirror-x'},
    {a:'p. 1 · #1',b:'p. 2 · #1',kind:'same'},
    {a:'p. 1 · #2',b:'p. 2 · #1',kind:'mirror-x'},
  ]);
  assert(!JSON.stringify(result).includes('png'));
});

test('saved crops allow comparison of vector figures, ignoring invalid regions and low-information rectangles',async()=>{
  const doc=await PDFDocument.create();
  const page=doc.addPage([400,100]);
  for(const x of [0,100,200])page.drawRectangle({x,y:0,width:30,height:100,color:x===200?rgb(0,1,0):rgb(0,0,1)});
  const pdfBytes=await doc.save();
  const empty=await checkFigures({pdfBytes});
  assert.equal(empty.status,'empty');
  assert.equal(empty.scanned,0);
  const figures=[0,.25,.5,.75,-1].map(x=>({page:1,crop:{x,y:0,width:.25,height:1}}));
  const data=await checkFigures({pdfBytes,figures});
  assert.equal(data.scanned,3);
  assert.deepEqual(data.duplicates,[{a:'p. 1 · #1',b:'p. 1 · #2',kind:'same'}]);
});

test('no PDF, corrupt PDF, cancellation and limited coverage are distinguishable',async()=>{
  assert.equal((await checkFigures({})).status,'missing');
  assert.equal((await checkFigures({pdfBytes:Buffer.from('Not a PDF')})).status,'unavailable');
  await assert.rejects(checkFigures({signal:AbortSignal.abort()}),{name:'AbortError'});
  const doc=await PDFDocument.create();
  for(let i=0;i<41;i++)doc.addPage([100,100]);
  assert.equal((await checkFigures({pdfBytes:await doc.save()})).truncated,true);
});

test('optional detectors cannot run by default and require valid structured output',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pw-detector-test-'));
  const names=['PAPER_WORKBENCH_FORENSICS_PYTHON','PAPER_WORKBENCH_COMMFOR_MODEL','PAPER_WORKBENCH_ELIES_DIR'];
  const old=names.map(k=>process.env[k]);
  for(const name of names)delete process.env[name];
  t.after(async()=>{
    names.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});
    await rm(root,{recursive:true,force:true});
  });
  assert.deepEqual(figureCapabilities(),{ai:false,elies:false});
  const pdfBytes=await testPdf();
  const missing=await checkFigures({pdfBytes,ai:true,elies:true});
  assert.equal(missing.ai.status,'unconfigured');
  assert.equal(missing.elies.status,'unconfigured');
  if(process.platform==='win32')return;
  const exe=join(root,'test executable');
  const setup=async expression=>writeFile(exe,'#!/usr/bin/env node\nlet data="";process.stdin.on("data",d=>data+=d).on("end",()=>{const images=JSON.parse(data);if(!images.every(i=>i.startsWith("iVBOR")))process.exit(2);console.log(JSON.stringify('+expression+'));});',{mode:0o700});
  await mkdir(join(root,'src'));
  await writeFile(join(root,'src','detector.py'),'');
  await setup('process.argv[4]==="ai"?images.map(()=>0.31):[[0,1]]');
  process.env[names[0]]=exe;process.env[names[1]]=exe;process.env[names[2]]=root;
  assert.deepEqual(figureCapabilities(),{ai:true,elies:true});
  const basic=await checkFigures({pdfBytes});
  assert.equal(basic.ai.status,'off');
  assert.equal(basic.elies.status,'off');
  const data=await checkFigures({pdfBytes,ai:true,elies:true});
  assert.equal(data.ai.status,'ok');
  assert.deepEqual(data.ai.scores[0],{image:'p. 1 · #1',score:0.31});
  assert.equal(data.elies.status,'ok');
  assert.deepEqual(data.elies.matches,[{a:'p. 1 · #1',b:'p. 1 · #2'}]);
  await setup('process.argv[4]==="ai"?images.map(()=>7):[[0,19]]');
  const invalid=await checkFigures({pdfBytes,ai:true,elies:true});
  assert.equal(invalid.ai.status,'unavailable');
  assert.equal(invalid.elies.status,'unavailable');
  assert.equal(invalid.scanned,3);
});

test('local Python adapter checks both within and across regions and cleans up image files',async t=>{
  const {existsSync}=await import('node:fs');
  if(!existsSync('/usr/bin/python3'))return t.skip('Python unavailable');
  const root=await mkdtemp(join(tmpdir(),'pw-keypoints-test-'));
  const keys=['PAPER_WORKBENCH_FORENSICS_PYTHON','PAPER_WORKBENCH_ELIES_DIR'];
  const previous=keys.map(k=>process.env[k]);
  t.after(async()=>{
    keys.forEach((key,i)=>{if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i];});
    await rm(root,{recursive:true,force:true});
  });
  const {readFile}=await import('node:fs/promises');
  await mkdir(join(root,'src'));
  await writeFile(join(root,'src','detector.py'),`
from pathlib import Path
class KeypointCopyMoveDetector:
    def __init__(self,output_dir,timeout):
        assert Path(output_dir).is_dir()
        Path(__file__).with_name('scratch.txt').write_text(str(Path(output_dir).parent))
    def detect_single_image(self,image):
        assert Path(image).read_bytes()[1:4] == b'PNG'
        return {'success':True, 'found_forgery':Path(image).stem=='1'}
    def detect_cross_image(self,left,right):
        return {'success':True, 'found_forgery':(Path(left).stem, Path(right).stem) in [('0','2'),('1','23')]}
`);
  process.env[keys[0]]='/usr/bin/python3';
  process.env[keys[1]]=root;
  const result=await checkFigures({pdfBytes:await testPdf(),elies:true});
  assert.equal(result.elies.status,'ok');
  assert.equal(result.elies.checked,3);
  assert.equal(result.elies.pairs,2);
  assert.deepEqual(result.elies.matches,[{a:'p. 1 · #1',b:'p. 2 · #1'},{a:'p. 1 · #2',b:'p. 1 · #2'}]);
  assert.equal(result.elies.checkedPairs,6);
  assert.equal(result.elies.attemptedPairs,6);
  const doc=await PDFDocument.create();
  const tile=createCanvas(80,80),ctx=tile.getContext('2d');
  ctx.fillStyle='teal';ctx.fillRect(0,0,40,80);
  const raster=await doc.embedPng(tile.toBuffer('image/png'));
  for(let i=0;i<24;i++)doc.addPage([140,140]).drawImage(raster,{x:20,y:20,width:80,height:80});
  const stages=[];
  let previews;
  const large=await checkFigures({pdfBytes:await doc.save(),elies:true,
    onImages:rows=>{previews=rows;},onStage:(...tick)=>stages.push(tick)});
  assert.equal(large.scanned,24);
  assert.equal(large.truncated,false);
  assert.equal(large.duplicatesTruncated,true);
  assert.equal(previews.length,24);
  assert.equal(large.elies.checked,24);
  assert.equal(large.elies.checkedPairs,300);
  assert.equal(large.elies.totalPairs,300);
  assert.deepEqual(stages,Array.from({length:301},(_,i)=>['elies',i,300]));
  assert.ok(large.elies.matches.some(m=>m.a===previews[1].label&&m.b===previews[23].label));
  const stub=join(root,'src','detector.py');
  await writeFile(stub,`
from pathlib import Path
class KeypointCopyMoveDetector:
    def __init__(self,output_dir,timeout):
        pass
    def detect_single_image(self,image):
        return {'success':False,'error':'Not enough keypoints'}
    def detect_cross_image(self,left,right):
        if Path(left).stem=='0':
            raise RuntimeError("bad image")
        return {'success':True,'found_forgery':True}
`);
  const partial=await checkFigures({pdfBytes:await testPdf(),elies:true});
  assert.equal(partial.elies.status,'partial');
  assert.equal(partial.elies.checked,2);
  assert.equal(partial.elies.checkedPairs,1);
  assert.equal(partial.elies.attemptedPairs,6);
  assert.deepEqual(partial.elies.matches,[{a:'p. 1 · #2',b:'p. 2 · #1'}]);
  await writeFile(stub,`
class KeypointCopyMoveDetector:
    def __init__(self,output_dir,timeout):
        pass
    def detect_single_image(self,*images):
        return {'success':False,'error':'Not enough keypoints'}
    detect_cross_image=detect_single_image
`);
  const insufficient=await checkFigures({pdfBytes:await testPdf(),elies:true});
  assert.equal(insufficient.elies.status,'insufficient');
  assert.equal(insufficient.elies.checked,0);
  assert.equal(insufficient.elies.checkedPairs,0);
  assert.equal(insufficient.elies.pairs,null);
  const scratch=await readFile(join(root,'src','scratch.txt'),'utf8');
  assert.equal(existsSync(scratch),false);
});

test('bounded vector charts require a caption and leave the detector budget for raster figures',async()=>{
  const doc=await PDFDocument.create(),chart=await PDFDocument.create();
  const panel=chart.addPage([180,120]);
  for(let i=0;i<5;i++)panel.drawRectangle({x:5+i*32,y:10,width:25,height:25+12*i,color:rgb(0,.2,.7)});
  const form=await doc.embedPage(panel);
  for(const label of ['Figure 1: A bounded chart','Figure 2 illustrates a trend','Table 1: Not a figure']){
    const page=doc.addPage([500,440]);
    page.drawPage(form,{x:90,y:140});
    page.drawText(label,{x:90,y:120,size:12});
  }
  const canvas=createCanvas(100,100),ctx=canvas.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,100,100);
  ctx.fillStyle='teal';ctx.fillRect(0,0,50,100);
  const raster=await doc.embedPng(canvas.toBuffer('image/png'));
  const grid=doc.addPage([500,440]);
  const draw=i=>grid.drawImage(raster,{x:10+(i%4)*120,y:10+Math.floor(i/4)*120,width:100,height:100});
  for(let i=0;i<11;i++)draw(i);
  let images;
  const scan=async()=>checkFigures({pdfBytes:await doc.save(),onImages:rows=>{images=rows;}});
  const first=await scan();
  assert.equal(first.scanned,12);
  assert.equal(first.ai.status,'off');
  assert.equal(first.elies.status,'off');
  assert.equal(images.length,12);
  assert.equal(images[0].label,'p. 4 · #1');
  assert.equal(images[11].label,'p. 1 · #1 · vector');
  for(const {png} of images){
    assert.ok(png instanceof Uint8Array);
    const bytes=Buffer.from(png);
    assert.equal(bytes.toString('ascii',1,4),'PNG');
    assert.ok(Math.max(bytes.readUInt32BE(16),bytes.readUInt32BE(20))<=640);
  }
  assert.ok(!JSON.stringify(first).includes('png'));
  doc.addPage([500,440]).drawImage(raster,{x:10,y:10,width:100,height:100});
  const second=await scan();
  assert.equal(second.scanned,13);
  assert.equal(images.length,13);
  assert.equal(images[12].label,'p. 1 · #1 · vector');
  assert.equal(images[11].label,'p. 5 · #1');
});

test('inline vector charts require grouped paths and a nearby caption, without body text or table rules',async()=>{
  const doc=await PDFDocument.create();
  for(const kind of ['chart','prose','reference','table','rules','far','ungrouped','other column']){
    const page=doc.addPage([600,720]);
    if(kind!=='ungrouped')page.pushOperators(pushGraphicsState());
    for(let i=0;i<10;i++){
      const x=70+i*18;
      if(kind==='rules'){
        page.drawLine({start:{x,y:300},end:{x,y:400}});
        page.drawLine({start:{x:70,y:300+i*10},end:{x:250,y:300+i*10}});
      }else page.drawRectangle({x,y:300,width:14,height:25+i*8,color:rgb(0,.2,.7)});
    }
    if(kind!=='ungrouped')page.pushOperators(popGraphicsState());
    if(kind==='prose')page.drawText('A long passage of text inside a group of vector paths should not be shown as an image.',{x:65,y:340,size:10});
    page.drawText(kind==='reference'?'Figure 1 illustrates an effect':kind==='table'?'Table 1: Data':'Figure 1: A chart',
      {x:kind==='other column'?320:63,y:kind==='far'?180:285,size:10});
  }
  let images;
  const result=await checkFigures({pdfBytes:await doc.save(),onImages:rows=>{images=rows;}});
  assert.equal(result.scanned,1);
  assert.equal(result.truncated,false);
  assert.deepEqual(images.map(i=>i.label),['p. 1 · #1 · vector']);
});

test('installed figure detectors process the same preview regions including a sparse diagram',
    {skip:process.env.PAPER_WORKBENCH_TEST_FORENSICS!=='1'},async()=>{
  assert.deepEqual(figureCapabilities(),{ai:true,elies:true});
  const doc=await PDFDocument.create(),page=doc.addPage([720,240]);
  const canvas=createCanvas(320,240),ctx=canvas.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,320,240);
  ctx.fillStyle='black';ctx.fillRect(0,0,150,240);
  const sparse=await doc.embedPng(canvas.toBuffer('image/png'));
  page.drawImage(sparse,{x:5,y:20,width:200,height:150});
  for(let i=0;i<100;i++){
    ctx.fillStyle='rgb('+[i*23%255,i*91%255,i*13%255].join(',')+')';
    ctx.fillRect((i*i*3+7)%287,(i*97)%179,17+i%23,20+(2*i)%43);
  }
  const texture=await doc.embedPng(canvas.toBuffer('image/png'));
  for(const x of [245,485])page.drawImage(texture,{x,y:20,width:200,height:150});
  let images;
  const result=await checkFigures({pdfBytes:await doc.save(),ai:true,elies:true,onImages:rows=>{images=rows;}});
  assert.equal(result.scanned,3);
  assert.equal(result.ai.status,'ok');
  assert.deepEqual(result.ai.scores.map(s=>s.image),images.map(i=>i.label));
  assert.equal(result.elies.status,'partial');
  assert.equal(result.elies.attemptedPairs,6);
  assert.ok(result.elies.checkedPairs>0&&result.elies.checkedPairs<6);
  assert.ok(result.elies.matches.some(m=>m.a===images[1].label&&m.b===images[2].label));
});
