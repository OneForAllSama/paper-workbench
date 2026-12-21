import {test,expect} from '@playwright/test';

test('reading displays measured values and opens the attached source crop page',async({page})=>{
 await page.goto('/zh/?demo=1&paper=demo-evidence-paper');
 const panel=page.locator('.reading-prose .figure-readouts');
 await panel.scrollIntoViewIfNeeded();
 await expect(panel.locator('canvas[data-rendered=true]')).toBeVisible();
 await expect(panel.locator('tbody tr td:last-child')).toHaveText(['0.62','0.78']);
 await expect(panel.locator('.readout-page')).toContainText('图 1 · p.2');
 await panel.locator('.readout-page').click();
 await expect(page.getByLabel('PDF 页码',{exact:true})).toHaveValue('2');
});

test('chart points keep separate sources and invalid pages cannot be opened',async({page})=>{
 const chart={title:'Sample',type:'bar',unit:'%',source:'Multiple sources',data:[
   {label:'A',value:2,source:'Table 1',page:2},
   {label:'B',value:3,source:'Table 2',page:3},
   {label:'C',value:4,source:'Invalid',page:42}
 ]};
 await page.route('**/api/demo/papers/demo-evidence-paper',async route=>{
   const res=await route.fetch(), json=await res.json();
   for(const version of json.paper.readingVersions){
     version.markdown='```chart\n'+JSON.stringify(chart)+'\n```';
     version.translations={};
   }
   await route.fulfill({response:res,json});
 });
 await page.goto('/zh/?demo=1&paper=demo-evidence-paper');
 const panel=page.locator('.reading-prose .reading-visual');
 await expect(panel.locator('.chart-selection')).toContainText('Table 1 · p.2');
 const points=panel.locator('svg g[role=button]');
 await points.nth(2).focus();
 await expect(panel.locator('.chart-selection button')).toHaveCount(0);
 await points.nth(1).focus();
 await expect(panel.locator('.chart-selection')).toContainText('Table 2 · p.3');
 await panel.locator('.chart-selection button').click();
 await expect(page.getByLabel('PDF 页码',{exact:true})).toHaveValue('3');
});
