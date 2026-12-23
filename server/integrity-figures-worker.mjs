import {parentPort,workerData} from 'node:worker_threads';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createCanvas} from '@napi-rs/canvas';
import {getDocument,OPS,Util,VerbosityLevel} from 'pdfjs-dist/legacy/build/pdf.mjs';

import {splitPanels} from './integrity-panels.mjs';
import {panelComparison} from './integrity-panel-matching.mjs';

const panels=panelComparison();
const root=path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const maxPages=40,maxImages=24,maxOperations=80_000;
const side=48;
const samples=[],duplicates=[];
let truncated=false,duplicatesTruncated=false;

// Some charts (notably TikZ) consist solely of paths inside a PDF q/Q
// graphics-state group. Aggregate children once on restore, never across
// unrelated groups. Rules and text alone must not constitute a figure.
function extend(group,[left,top,right,bottom],count){
  group.left=Math.min(group.left,left);group.top=Math.min(group.top,top);
  group.right=Math.max(group.right,right);group.bottom=Math.max(group.bottom,bottom);
  group.count+=count;
}

// Map visible raster placements to rotated page coordinates. Compare rendered
// pixels, not just PDF object names: one XObject can have multiple transforms.
async function regions(ops,viewport,crops,page){
  const rects=[];
  const backgrounds=[];
  const add=({x,y,width,height},vector=false)=>{
    if(![x,y,width,height].every(Number.isFinite))return;
    const left=Math.max(0,Math.round(x)),top=Math.max(0,Math.round(y));
    const w=Math.min(Math.floor(viewport.width),Math.round(x+width))-left;
    const h=Math.min(Math.floor(viewport.height),Math.round(y+height))-top;
    if(Math.min(w,h)<48)return;
    // Avoid counting a saved crop and the raster it contains twice.
    for(const other of rects){
      const overlap=Math.max(0,Math.min(left+w,other.x+other.w)-Math.max(left,other.x))
        *Math.max(0,Math.min(top+h,other.y+other.h)-Math.max(top,other.y));
      if(overlap>0.8*Math.min(w*h,other.w*other.h))return;
    }
    if(rects.length>=64){truncated=true;return;}
    rects.push({x:left,y:top,w,h,vector});
  };
  for(const {x,y,width,height} of crops){
    add({x:x*viewport.width,y:y*viewport.height,width:width*viewport.width,height:height*viewport.height});
  }
  let matrix=viewport.transform;
  // LaTeX often embeds a chart as a bounded vector Form XObject rather
  // than a bitmap. Count actual paths inside each form, including its
  // children. Consider these only after saved crops and raster placements.
  const stack=[],forms=[],vectors=[],inline=[];
  let clip=[0,0,viewport.width,viewport.height];
  let paths=0;
  function image(local){
    const [a,b,c,d,e,f]=local?Util.transform(matrix,local):matrix;
    const placement={x:e+Math.min(a,0)+Math.min(c,0),y:f+Math.min(b,0)+Math.min(d,0),
      width:Math.abs(a)+Math.abs(c),height:Math.abs(b)+Math.abs(d)};
    // A full-page watermark may precede and obscure every real figure in
    // the overlap filter. Prefer a smaller placement, regardless of order.
    if(placement.width>=viewport.width*.97&&placement.height>=viewport.height*.97){
      if(!backgrounds.length)backgrounds.push(placement);
    }else add(placement);
  }
  for(let i=0;i<ops.fnArray.length;i++){
    const op=ops.fnArray[i],args=ops.argsArray[i];
    if(op===OPS.save||op===OPS.beginGroup){
      stack.push({matrix,clip,left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity,count:0});
    }
    else if(op===OPS.restore||op===OPS.endGroup){
      const group=stack.pop();
      matrix=group?.matrix||viewport.transform;
      clip=group?.clip||[0,0,viewport.width,viewport.height];
      if(!group?.count||forms.length)continue;
      const {left,top,right,bottom,count}=group;
      if(stack.length)extend(stack.at(-1),[left,top,right,bottom],count);
      const width=right-left,height=bottom-top;
      if(count>=8&&width>=viewport.width*.15&&height>=viewport.height*.05&&
          width*height<=viewport.width*viewport.height*.4&&inline.length<128)
        inline.push({x:left,y:top,width,height});
    }
    else if(op===OPS.constructPath){
      paths++;
      if(forms.length||!stack.length||args[2]?.length!==4)continue;
      const box=[Infinity,Infinity,-Infinity,-Infinity];
      Util.axialAlignedBoundingBox(args[2],matrix,box);
      if(!box.every(Number.isFinite))continue;
      const visible=[Math.max(box[0],clip[0]),Math.max(box[1],clip[1]),Math.min(box[2],clip[2]),Math.min(box[3],clip[3])];
      if([OPS.clip,OPS.eoClip].includes(ops.fnArray[i-1]))clip=visible;
      if(args[0]!==OPS.endPath&&visible[2]-visible[0]>viewport.scale&&visible[3]-visible[1]>viewport.scale)
        extend(stack.at(-1),visible,1);
    }
    else if(op===OPS.paintFormXObjectEnd){
      matrix=stack.pop()?.matrix||viewport.transform;
      const form=forms.pop();
      if(form?.bounds&&paths-form.start>=4&&vectors.length<128)vectors.push(form.bounds);
    }
    else if(op===OPS.paintFormXObjectBegin){
      stack.push({matrix,clip});
      if(args[0])matrix=Util.transform(matrix,args[0]);
      const form={start:paths};
      if(args[1]?.length===4){
        const box=[Infinity,Infinity,-Infinity,-Infinity];
        Util.axialAlignedBoundingBox(args[1],matrix,box);
        const [x,y,right,bottom]=box,width=right-x,height=bottom-y;
        if(x>=0&&y>=0&&right<=viewport.width&&bottom<=viewport.height&&
          width>=viewport.width*.08&&height>=viewport.height*.05&&
          width*height<=viewport.width*viewport.height*.5)form.bounds={x,y,width,height};
      }
      forms.push(form);
    }else if(op===OPS.transform)matrix=Util.transform(matrix,args);
    else if(op===OPS.paintImageXObject||op===OPS.paintInlineImageXObject)image();
    else if(op===OPS.paintImageXObjectRepeat){
      const [,sx,sy,positions]=args;
      if(positions.length>512)truncated=true;
      for(let j=0;j<Math.min(512,positions.length);j+=2)image([sx,0,0,sy,positions[j],positions[j+1]]);
    }else if(op===OPS.paintInlineImageXObjectGroup){
      if(args[1].length>256)truncated=true;
      for(const entry of args[1].slice(0,256))if(entry.transform)image(entry.transform);
    }
    if(rects.length>=64){truncated=true;break;}
  }
  if(vectors.length||inline.length){
    // Require nearby caption punctuation. Never infer a crop from a page
    // of prose, a referenced figure number, a table, or a caption alone.
    const content=await page.getTextContent().catch(()=>null);
    const captions=[],prose=[];
    for(const item of content?.items||[]){
      if(!item.str)continue;
      const caption=/^\s*(?:Figure|Fig\.|图)\s*(?:[A-Z]?\d+[a-z]?|[IVX]+)\s*[:.：．]/iu.test(item.str);
      if(!caption&&item.str.length<35)continue;
      const [, , , ,x,y]=Util.transform(viewport.transform,item.transform);
      const line={x,y,right:x+item.width*viewport.scale,height:item.height*viewport.scale};
      if(caption&&captions.length<32)captions.push(line);
      if(item.str.length>=35&&line.right-line.x>=viewport.width*.17)prose.push(line);
      if(prose.length>=500){inline.length=0;break;}
    }
    for(const box of vectors){
      const bottom=box.y+box.height;
      if(captions.some(c=>c.y>=bottom&&c.y-bottom<=viewport.height*.075&&
          Math.min(box.x+box.width,c.right)>Math.max(box.x,c.x)))add(box,true);
    }
    // Prefer a complete multi-panel plot over a nested panel. Extend the
    // path bounds just enough for axis labels, short of the caption or body.
    for(const box of inline.sort((a,b)=>b.width*b.height-a.width*a.height)){
      const bottom=box.y+box.height,right=box.x+box.width;
      const caption=captions.find(c=>c.y>=bottom&&c.y-bottom<=viewport.height*.05&&
        c.x>=box.x-viewport.width*.12&&c.x<box.x+box.width*.65);
      if(!caption)continue;
      const pad=viewport.width*.041;
      const left=box.x-pad;
      let top=box.y-pad;
      const end=Math.min(bottom+pad,caption.y-caption.height);
      for(const line of prose){
        if(line.x>=right+pad||line.right<=left||line.y>=caption.y-1)continue;
        if(line.y>=top-viewport.scale*5&&line.y-line.height<=end)top=line.y+viewport.scale*5;
      }
      if(top>box.y||end<bottom-viewport.scale*2)continue;
      add({x:left,y:top,width:box.width+2*pad,height:end-top},true);
    }
  }
  if(!rects.length&&backgrounds.length){
    const text=await page.getTextContent().catch(()=>null);
    if(!text?.items.some(item=>item.str?.length>=35))add(backgrounds[0]);
  }
  return rects;
}

function compare(a,b){
  if(Math.abs(Math.log(a.ratio/b.ratio))>0.035)return;
  // Conservative whole-region match only. A small matching subset or a
  // common white background should never be sufficient for a match.
  let best=Infinity,kind;
  for(const [name,flipX,flipY] of [['same',false,false],['mirror-x',true,false],['mirror-y',false,true],['rotate-180',true,true]]){
    let error=0;
    for(let y=0;y<side;y++){
      const row=(flipY?side-1-y:y)*side;
      for(let x=0;x<side;x++){
        const i=(y*side+x)*4,j=(row+(flipX?side-1-x:x))*4;
        for(let k=0;k<3;k++)error+=(a.rgb[i+k]-b.rgb[j+k])**2;
      }
    }
    if(error<best){best=error;kind=name;}
  }
  const rmse=Math.sqrt(best/(3*side**2));
  if(rmse<=Math.min(7,0.16*Math.min(a.deviation,b.deviation))){
    if(duplicates.length<40)duplicates.push({a:a.label,b:b.label,kind});
    else duplicatesTruncated=true;
  }
}

function sample(canvas,{x,y,w,h,vector},label){
  const tile=createCanvas(side,side),ctx=tile.getContext('2d');
  ctx.imageSmoothingQuality='high';
  ctx.drawImage(canvas,x,y,w,h,0,0,side,side);
  const rgb=ctx.getImageData(0,0,side,side).data;
  let variance=0;
  for(let k=0;k<3;k++){
    let sum=0,squared=0;
    for(let i=k;i<rgb.length;i+=4){sum+=rgb[i];squared+=rgb[i]**2;}
    variance+=squared/side**2-(sum/side**2)**2;
  }
  const deviation=Math.sqrt(variance/3);
  if(!(deviation>=10))return;
  const entry={label:vector?label+' · vector':label,ratio:w/h,rgb,deviation,vector};
  for(const previous of samples)compare(previous,entry);
  const scale=Math.min(1,1024/Math.max(w,h));
  const region=createCanvas(Math.round(w*scale),Math.round(h*scale));
  const context=region.getContext('2d');
  context.drawImage(canvas,x,y,w,h,0,0,region.width,region.height);
  const raster=context.getImageData(0,0,region.width,region.height);
  panels.add(entry.label,raster,splitPanels(raster,panels.limit));
  if(workerData.includeImages){
    const thumb=Math.min(1,640/Math.max(w,h));
    const small=createCanvas(Math.round(w*thumb),Math.round(h*thumb));
    small.getContext('2d').drawImage(canvas,x,y,w,h,0,0,small.width,small.height);
    entry.png=small.toBuffer('image/png');
  }
  samples.push(entry);
}

let task;
try{
  task=getDocument({data:workerData.bytes,isEvalSupported:false,useSystemFonts:true,
    maxImageSize:24_000_000,canvasMaxAreaInBytes:32_000_000,verbosity:VerbosityLevel.ERRORS,
    standardFontDataUrl:path.join(root,'standard_fonts/'),wasmUrl:path.join(root,'wasm/')});
  const pdf=await task.promise;
  truncated=pdf.numPages>maxPages;
  for(let n=1;n<=Math.min(pdf.numPages,maxPages);n++){
    if(samples.length===maxImages){truncated=true;break;}
    let page;
    try{
      page=await pdf.getPage(n);
      const natural=page.getViewport({scale:1});
      const scale=Math.min(2,1600/Math.max(natural.width,natural.height));
      if(!Number.isFinite(scale)||scale<=0){truncated=true;continue;}
      const viewport=page.getViewport({scale}),ops=await page.getOperatorList();
      if(ops.fnArray.length>maxOperations){truncated=true;continue;}
      const rects=await regions(ops,viewport,workerData.figures.filter(f=>f.page===n).map(f=>f.crop),page);
      if(!rects.length)continue;
      const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
      await page.render({viewport,canvas,canvasContext:canvas.getContext('2d'),background:'#fff'}).promise;
      for(const [i,rect] of rects.entries()){
        if(samples.length===maxImages){truncated=true;break;}
        sample(canvas,rect,'p. '+n+' · #'+(i+1));
      }
    }catch{
      // A malformed later page cannot invalidate earlier comparisons.
      truncated=true;
    }finally{page?.cleanup();}
  }
  parentPort.postMessage({scanned:samples.length,truncated,duplicates,duplicatesTruncated,panels:panels.finish(),
    images:samples.filter(s=>s.png).sort((a,b)=>Number(a.vector)-Number(b.vector)).map(({label,png})=>({label,png}))});
}catch{parentPort.postMessage({error:true});}
finally{await task?.destroy().catch(()=>{});}
