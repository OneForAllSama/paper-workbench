import test from 'node:test';
import assert from 'node:assert/strict';
import {PDFDocument} from 'pdf-lib';
import {createCanvas} from '@napi-rs/canvas';
import {checkFigures} from '../server/integrity-figures.mjs';
import {eliesProgress} from '../server/integrity-elies.mjs';

test('interrupted ELIES results preserve only distinct successful comparisons',()=>{
  const regions=Array.from({length:6},(_,i)=>({label:String(i)}));
  const parser=eliesProgress(regions);
  parser.accept('{"pair":[0,5,"mat');
  parser.accept('ch"]}\n{"pair":[1,1,"clear"]}\n{"pair":[4,4,"sparse"]}\n');
  parser.accept('{"pair":[1,4,"failed"]}\n{"pair":[2,2');
  const data=parser.finish(null);
  assert.equal(data.status,'partial');
  assert.equal(data.checked,3);
  assert.equal(data.checkedPairs,2);
  assert.equal(data.attemptedPairs,4);
  assert.equal(data.totalPairs,21);
  assert.deepEqual(data.skipped,{sparse:1,failed:1,unattempted:17});
  assert.deepEqual(data.matches,[{a:'0',b:'5'}]);
  assert.equal(parser.finish({matches:[[0,5]],skipped:[]}),null);
  for(const bad of [[0,1,'match'],[0,6,'match'],[3,1,'match'],[0,2,'unknown']]){
    const invalid=eliesProgress(regions);
    invalid.accept('{"pair":[0,1,"clear"]}\n'+JSON.stringify({pair:bad})+'\n');
    assert.equal(invalid.finish(null),null);
  }
});

function tile(seed){
  const canvas=createCanvas(128,128),ctx=canvas.getContext('2d');
  for(let y=0;y<128;y+=4)for(let x=0;x<128;x+=4){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const value=22+(seed>>>24)%201;
    ctx.fillStyle='rgb('+[value,value,value].join(',')+')';
    ctx.fillRect(x,y,4,4);
  }
  return canvas;
}

test('a mirrored panel in a different layout survives PDF rendering and a full-page overlay',async()=>{
  const pdf=await PDFDocument.create();
  const background=await pdf.embedPng(tile(71).toBuffer('image/png'));
  for(let n=1;n<=6;n++){
    const page=pdf.addPage([500,400]);
    if(n!==1&&n!==6)continue;
    const cols=n===1?2:3;
    const grid=createCanvas(cols*140-12,268),ctx=grid.getContext('2d');
    ctx.fillStyle=n===1?'white':'black';ctx.fillRect(0,0,grid.width,grid.height);
    for(let i=0;i<cols*2;i++){
      ctx.save();
      ctx.translate(i%cols*140,Math.floor(i/cols)*140);
      const copy=n===6&&i===2;
      if(copy){ctx.translate(128,0);ctx.scale(-1,1);}
      ctx.drawImage(tile(copy?10:n*10+i),0,0);
      ctx.restore();
    }
    if(n===6)page.drawImage(background,{x:0,y:0,width:500,height:400});
    const image=await pdf.embedPng(grid.toBuffer('image/png'));
    page.drawImage(image,{x:15,y:15,width:grid.width,height:grid.height});
  }
  const report=await checkFigures({pdfBytes:await pdf.save()});
  assert.equal(report.scanned,2);
  assert.equal(report.duplicates.length,0);
  const {regions,checkedPairs,totalPairs,matches}=report.panels;
  assert.deepEqual(regions.map(r=>r.boxes.length),[4,6]);
  assert.equal(totalPairs,45);
  assert.equal(checkedPairs,45);
  assert.equal(matches.length,1);
  assert.deepEqual(matches[0].a,{image:'p. 1 · #1',index:0});
  assert.deepEqual(matches[0].b,{image:'p. 6 · #1',index:2});
  assert.equal(matches[0].transform,'mirror-x');
  assert.ok(matches[0].score>.95);
  for(const {boxes} of regions)for(const {x,y,width,height} of boxes){
    assert.ok(x>=0&&y>=0&&width>0&&height>0&&x+width<=1&&y+height<=1);
  }
  assert.doesNotMatch(JSON.stringify(report),/png|pixels|base64/i);
});
