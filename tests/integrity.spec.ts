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
