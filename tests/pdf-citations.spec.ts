import {test,expect} from '@playwright/test';

test('opening a saved numeric quote never highlights the tail of a longer decimal',async({page})=>{
  // The built-in example has the value 0.16 once on page two.
  await page.route('**/api/demo/papers/demo-evidence-paper',async route=>{
    const response=await route.fetch(), json=await response.json();
    for(const version of json.paper.readingVersions){
      version.markdown='[Partial value](#page=2 "16")\n\n[Whole value](#page=2 "0.16")';
      version.translations={};
    }
    await route.fulfill({response,json});
  });
  await page.goto('/en/?demo=1&paper=demo-evidence-paper');
  const citations=page.locator('.reading-prose .citation-link');
  const highlights=page.locator('[data-pdf-page="2"] .pdf-search-highlight');
  await citations.first().click();
  await expect(page.getByLabel('PDF page number',{exact:true})).toHaveValue('2');
  await expect(page.locator('.pdf-citation-status')).toContainText('No exact passage match');
  await expect(highlights).toHaveCount(0);
  await page.getByRole('tab',{name:'Overview',exact:true}).click();
  await citations.last().click();
  await expect(page.locator('.pdf-citation-status')).toContainText('Source passage located');
  await expect(highlights.first()).toBeVisible();
});
