import {test, expect} from '@playwright/test';

const papers = [
  {id:'one', title:'Recurrent memory for long documents', createdAt:'2026-10-03', impactRevision:'a'.repeat(64)},
  {id:'two', title:'Context retrieval through local attention', createdAt:'2026-10-02', impactRevision:'b'.repeat(64)},
  {id:'three', title:'Signals with missing abstracts', createdAt:'2026-10-01', impactRevision:'c'.repeat(64), impactUnavailable:'excerpt'},
].map(item => ({...item, source:'arxiv', authors:['Example Author'], favorite:false, tags:[],
  abstract:'A synthetic document used solely for testing the ranking interface. '.repeat(6)}));

for (const mode of ['library','search','saved']) test(`opt-in ranking in ${mode}`, async ({page}, info) => {
  const posts: string[] = [];
  const bookmarks: boolean[] = [];
  const stored = {...papers[1], url:'https://arxiv.org/abs/2601.00002'};
  const library = mode === 'library';
  const saved = mode === 'saved';
  const fixtures = saved ? [
    ...papers.map(p => ({...p, favorite:true, impactOrigin:'http://127.0.0.1:8765'})),
    {...papers[0], id:'not-saved', title:'A paper outside the selection'},
  ] : papers;
  await page.route('**/api/**', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/papers') return route.fulfill({json:{papers:library || saved ? fixtures : [stored]}});
    if (path === '/api/search') return route.fulfill({json:{papers:[
      papers[0], {...stored, id:'arxiv:2601.00002', remote:true}, papers[2],
    ]}});
    if (mode === 'search' && req.method() === 'PATCH' && path === '/api/papers/two') {
      const {favorite} = req.postDataJSON();
      bookmarks.push(favorite);
      return route.fulfill({json:{paper:{...stored, favorite}}});
    }
    if (path.endsWith('/impact')) {
      const id = path.split('/')[3];
      const item = papers.find(p => p.id === id)!;
      expect(req.postDataJSON()).toEqual({consent:true, revision:item.impactRevision});
      posts.push(id);
      const score = id === 'one' ? 0.22 : 0.91;
      return route.fulfill({json:{impact:{score,rawScore:score,model:'ssocean/NAIP',createdAt:new Date().toISOString()}}});
    }
    if (req.method() !== 'GET') throw new Error('Unexpected write ' + path);
    await route.continue();
  });
  await page.goto(library ? '/en/?view=library' : saved ? '/zh/?view=saved' : '/zh/');
  if (mode === 'search') {
    await expect(page.locator('.paper-card h3')).toHaveText(stored.title);
    const query = page.getByLabel('搜索论文或粘贴网址');
    await query.fill('attention');
    await query.press('Enter');
  }
  const action = page.getByRole('button', {name:library ? 'Predict impact' : '预测影响力'});
  await action.click();
  const dialog = page.locator('.impact-dialog');
  await expect(dialog).toContainText('NAIP v1');
  if (saved) {
    await expect(dialog).toContainText('http://127.0.0.1:8765');
    await expect(dialog).not.toContainText('Hugging Face');
  }
  await expect(dialog.getByRole('checkbox').last()).toBeDisabled();
  await expect(dialog.getByRole('checkbox')).toHaveCount(3);
  expect(posts).toEqual([]);
  await dialog.locator('summary').first().click();
  await expect(dialog.locator('details p').first()).toBeVisible();
  await dialog.locator('summary').first().click();
  await dialog.getByRole('button',{name:/Send and predict|发送并预测/}).click();
  await expect(dialog.locator('.impact-badge')).toHaveCount(2);
  expect(posts).toEqual(['one','two']);
  await dialog.getByRole('button',{name:/Rank by impact|按影响力排序/}).click();
  const titles = page.locator(library ? '.collection-paper h2' : '.paper-card h3');
  await expect(titles).toHaveText([papers[1].title,papers[0].title,papers[2].title]);
  await expect(page.locator('.impact-badge').first()).toContainText('0.9100');
  if (mode === 'search') {
    const top = page.locator('.paper-card').first();
    await top.getByRole('button', {name:'收藏论文'}).click();
    await top.getByRole('button', {name:'取消收藏'}).click();
    await expect(top.getByRole('button', {name:'收藏论文'})).toBeVisible();
    expect(bookmarks).toEqual([true, false]);
    await expect(titles.first()).toHaveText(stored.title);
    await expect(top.locator('.impact-badge')).toContainText('0.9100');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({path:info.outputPath('ranking.png')});
  await page.locator('.collection-sort').selectOption(library ? 'recent' : 'default');
  await expect(titles.first()).toHaveText(papers[0].title);
  expect(posts).toHaveLength(2);
});

test('a disconnected search can be retried and is distinct from a genuine empty result', async ({page}) => {
  const scoring = { versions:['v1'],origin:'http://127.0.0.1:8765' };
  let state='offline', posts=0;
  await page.route('**/api/search**', async route => {
    const url=new URL(route.request().url());
    if (route.request().method()==='POST') { posts++; return route.abort(); }
    if (!url.searchParams.get('q')) return route.fulfill({json:{papers:[],scoring}});
    if (state==='offline') return route.abort('connectionrefused');
    if (state==='partial') return route.fulfill({json:{papers:[],scoring,searchStatus:{kind:'partial'}}});
    const paper={...papers[0],id:'arxiv:2601.00001',remote:true,searchScoreId:'arxiv:2601.00001',
      searchScores:{v1:{score:0.7,rawScore:0.619}}};
    return route.fulfill({json:{papers:state==='empty'?[]:[paper],scoring}});
  });
  await page.goto('/zh/');
  await page.locator('.search-box input').fill('linear attention');
  await page.locator('.search-box button').click();
  for (const message of ['无法连接本地工作台','arXiv 暂时不可用']) {
    await expect(page.locator('.search-notice')).toContainText(message);
    await expect(page.locator('.papers-section .count')).toHaveCount(0);
    await expect(page.locator('.papers-section .empty-state')).toHaveCount(0);
    state=state==='offline'?'partial':'ok';
    await page.locator('.search-notice button').click();
  }
  await expect(page.locator('.paper-card .impact-badge')).toContainText('0.7000');
  await expect(page.locator('.search-box input')).toHaveValue('linear attention');
  state='empty';
  await page.locator('.search-box button').click();
  await expect(page.locator('.papers-section .count')).toHaveText('0');
  await expect(page.locator('.empty-state')).toContainText('还没有找到相关论文');
  expect(posts).toEqual(0);
});

test('automatic public scoring and citation requests only resume after explicit opt-in', async ({page}) => {
  const scoring = {versions:['v1'], origin:'https://example.test'};
  const item = {...papers[0], id:'arxiv:2601.00001', remote:true, searchScoreId:'arxiv:2601.00001'};
  const posts: string[] = [];
  await page.route('**/api/search**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET') {
      const json = url.searchParams.get('q')
        ? {papers:[item], scoring, citationSource:'OpenAlex'} : {papers:[], scoring};
      return route.fulfill({json});
    }
    posts.push(url.pathname);
    if (url.pathname === '/api/search/citations') return route.fulfill({json:{
      provider:'OpenAlex', topic:'vision', asOf:'2026-01-01', fetchedAt:'2026-01-01T12:00:00Z',
      complete:true, fresh:true, rows:{[item.id]:{count:4, score:null, n:0}},
    }});
    return route.fulfill({json:{version:'v1', score:0.6, rawScore:0.6}});
  });
  await page.goto('/en/');
  const toggle = page.getByRole('checkbox', {name:'Auto-score'});
  const search = async () => {
    await page.locator('.search-box input').fill('vision');
    await page.locator('.search-box input').press('Enter');
    await expect(page.locator('.score-progress')).toBeVisible();
  };
  await expect(toggle).not.toBeChecked();
  await search();
  expect(posts).toEqual([]);
  await toggle.check();
  await expect(page.locator('.impact-badge')).toContainText('0.6000');
  await expect(page.locator('.citation-count')).toContainText('4');
  await page.reload();
  await expect(toggle).toBeChecked();
  await search();
  await expect(page.locator('.impact-badge')).toContainText('0.6000');
  await expect(page.locator('.citation-count')).toContainText('4');
  await toggle.uncheck();
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await search();
  expect(posts.sort()).toEqual(['/api/search/citations','/api/search/citations','/api/search/score','/api/search/score']);
});
