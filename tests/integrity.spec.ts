import {test,expect} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {createCanvas} from '@napi-rs/canvas';

test('check a temporary PDF, inspect a figure, and keep verification opt-in',async({page})=>{
  const pdf=await PDFDocument.create();
  const canvas=createCanvas(360,240);
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#fff';
  ctx.fillRect(0,0,360,240);
  ctx.fillStyle='#21708f';
  ctx.fillRect(20,40,45,180);
  ctx.fillRect(80,140,45,80);
  ctx.fillRect(140,160,45,60);
  const image=await pdf.embedPng(canvas.toBuffer('image/png'));
  const sheet=pdf.addPage();
  sheet.drawText('Training Details. We train for 12 epochs with a batch size of 16.',{size:14,x:30,y:720});
  sheet.drawImage(image,{x:45,y:410,width:360,height:240});
  const posts:string[]=[];
  page.on('request',req=>{if(req.method()==='POST')posts.push(new URL(req.url()).pathname);});
  await page.goto('/zh/');
  await page.getByRole('button',{name:'可信度核查',exact:true}).first().click();
  const modal=page.getByRole('dialog',{name:'可信度核查'});
  await modal.locator('input[type=file]').setInputFiles({name:'sample.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())});
  await expect(modal).toContainText('sample.pdf');
  await modal.getByText('对照训练配置',{exact:true}).click();
  await modal.getByLabel('训练配置',{exact:true}).fill('batch_size: 32');
  await modal.getByRole('button',{name:'核查全文与图片'}).click();
  await expect(modal.locator('.ic-complete')).toContainText('1 页',{timeout:30000});
  await expect(modal.locator('.ic-verify')).toBeVisible();
  await expect(modal.locator('.ic-original')).toHaveJSProperty('complete',true);
  expect(await modal.locator('.ic-original').evaluate((node:HTMLImageElement)=>node.naturalWidth)).toBeGreaterThan(0);
  await expect(modal.getByRole('link',{name:'OpenAI Verify'})).toHaveAttribute('href',/^https:\/\/openai\.com\/verify/);
  await modal.getByText('申请与连接 API',{exact:true}).click();
  await expect(modal.getByRole('link',{name:'创建项目密钥'})).toHaveAttribute('href','https://platform.openai.com/api-keys');
  await modal.getByRole('button',{name:'Google Verify AI'}).click();
  await expect(modal.getByRole('link',{name:'申请 Verify AI'})).toHaveAttribute('href',/^https:\/\/docs\.google\.com\/forms\//);
  await expect(modal.getByRole('link',{name:'Google SynthID Detector'})).toHaveAttribute('href','https://synthid.com/');
  await expect(modal).toContainText('batch_size · 需核对');
  expect(posts.filter(p=>p.startsWith('/api/integrity/'))).toEqual(['/api/integrity/file']);
  expect(await modal.locator('.ic-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBeTruthy();
});

test('reader actions fit an English paper with an external link and leave the assistant reachable', async ({page}) => {
  const paper = {id:'integrity-layout',title:'Questions and evidence',authors:[],abstract:'A controlled study.',
    text:'Original evidence.',url:'https://example.org/study',source:'web',tags:[],createdAt:'2026-10-22T00:00:00Z'};
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/events') return route.continue();
    const replies:Record<string,unknown> = {
      '/api/settings':{provider:'openai',model:'test-model',modelConfigured:false,apiKeyConfigured:false,baseUrl:'https://example.org/v1'},
      '/api/papers':{papers:[paper]}, ['/api/papers/'+paper.id]:{paper},
      '/api/collections':{collections:[]}, '/api/conversations':{conversations:[]}, '/api/chats':{messages:[]},
    };
    await route.fulfill({json:replies[path] ?? {annotations:[],activities:[]}});
  });
  await page.goto('/en/?paper='+paper.id);
  const actions = page.locator('.paper-actions');
  await expect(actions.getByRole('button',{name:'Integrity check',exact:true})).toBeVisible();
  await expect(actions.getByRole('link')).toHaveAttribute('href',paper.url);
  expect(await actions.evaluate(node => node.scrollWidth <= node.clientWidth+1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1)).toBe(true);
  await page.getByRole('button',{name:'Open floating assistant',exact:true}).click();
  await expect(page.getByLabel('Ask the research assistant',{exact:true})).toBeVisible();
});

test('panel previews stay local and comparison coverage includes all extracted regions',async({page})=>{
  const canvas=createCanvas(160,80);
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#21708f';ctx.fillRect(0,0,80,80);
  ctx.fillStyle='#edc524';ctx.fillRect(80,0,80,80);
  const png=canvas.toBuffer('image/png');
  const previews=Array.from({length:6},(_,i)=>({label:'p. '+(i+1)+' · #1',id:'region-'+i}));
  const boxes=[0,0.5].map(x=>({x,y:0,width:0.5,height:1}));
  const a={image:previews[0].label,index:0},b={image:previews[5].label,index:1};
  const panels={regions:previews.map(({label},i)=>({image:label,boxes:i===0||i===5?boxes:[]})),
    totalPairs:6,checkedPairs:4,truncated:false,matches:[{a,b,transform:'mirror-x',score:0.876},
      {a:{...a,index:1},b:{...b,index:0},transform:'same',score:0.842}]};
  const audit={scope:'text',pdfSource:'file',pageCount:6,checkedAt:new Date().toISOString(),truncated:false,
    analysis:{signals:[],metrics:[],metricsSkipped:0,configs:[],referenceDois:[]}};
  const posts:string[]=[];
  page.on('request',req=>{if(req.method()==='POST')posts.push(new URL(req.url()).pathname);});
  await page.route('**/api/integrity',r=>r.fulfill({json:{online:true,upload:true,progress:true,elies:true}}));
  await page.route('**/api/integrity/images/*',r=>r.fulfill({contentType:'image/png',body:png}));
  await page.route('**/api/integrity/progress/**',r=>r.fulfill({json:{stage:'elies',bytes:7,total:21}}));
  let finish!:()=>void;
  const ready=new Promise<void>(resolve=>{finish=resolve;});
  let run=0;
  await page.route('**/api/integrity/file',async route=>{
    await ready;
    const legacy=run++===0;
    const elies=legacy?{status:'ok',pairs:0,checked:4,checkedPairs:10,attemptedPairs:10,matches:[]}:
      {status:'partial',pairs:0,checked:6,checkedPairs:14,attemptedPairs:17,totalPairs:21,
        skipped:{sparse:2,failed:1,unattempted:4},matches:[]};
    await route.fulfill({json:{...audit,figures:{scanned:6,truncated:true,duplicates:[],status:'ok',previews,elies,
      ...(!legacy&&{panels})}}});
  });
  await page.goto('/zh/');
  await page.getByRole('button',{name:'可信度核查',exact:true}).first().click();
  const modal=page.getByRole('dialog',{name:'可信度核查'});
  await modal.locator('input[type=file]').setInputFiles({name:'panels.pdf',mimeType:'application/pdf',
    buffer:Buffer.from(await (await PDFDocument.create()).save())});
  const runCheck=modal.getByRole('button',{name:'一键核查全文与图片'});
  await runCheck.click();
  try{
    await expect(modal.getByRole('progressbar',{name:'ELIES 比对进度'})).toBeVisible();
    await expect(modal).toContainText('ELIES 已尝试比对 7/21');
  }finally{finish();}
  const coverage=modal.locator('.ic-elies');
  await expect(coverage).toContainText('覆盖区域 4/6 · 已完成比对 10/21');
  await expect(coverage).toContainText('未尝试 11');
  await expect(coverage).not.toContainText('10/10');
  await runCheck.click();
  await expect(coverage).toContainText('覆盖区域 6/6 · 已完成比对 14/21');
  await expect(coverage).toContainText('特征点不足 2 · 失败 1 · 未尝试 4');
  await expect(modal.locator('.ic-overview')).toContainText('需复核');
  await expect(modal.locator('#ic-figures')).toContainText('仅扫描部分内容');
  const viewer=modal.locator('.ic-panels');
  await expect(viewer).toContainText('已拆分区域 2/6 · 4 个子图 · 已比对 4/6');
  await expect(viewer).toContainText('相似度 0.876 · 水平翻转');
  await expect(viewer.locator('.ic-panel-pair figcaption')).toHaveText(['p. 1 · #1 · A','p. 6 · #1 · B']);
  await expect(viewer.locator('.ic-panel-box.selected')).toHaveCount(2);
  await viewer.getByRole('button',{name:'放大对比'}).click();
  await expect(viewer.locator('.ic-panel-pair .ic-panel-box')).toHaveCount(0);
  await viewer.getByLabel('子图相似候选').selectOption('1');
  await expect(viewer.locator('.ic-panel-pair figcaption')).toHaveText(['p. 1 · #1 · B','p. 6 · #1 · A']);
  await viewer.getByRole('button',{name:'查看原图位置'}).click();
  await viewer.getByText('查看自动拆分边界').click();
  await viewer.getByLabel('查看拆分区域').selectOption('1');
  await expect(viewer.locator('details figcaption')).toHaveText('p. 6 · #1');
  await expect(viewer.locator('details .ic-panel-box')).toHaveCount(2);
  expect(await modal.locator('.ic-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBeTruthy();
  expect(posts.filter(p=>p.startsWith('/api/integrity/'))).toEqual(['/api/integrity/file','/api/integrity/file']);
});
