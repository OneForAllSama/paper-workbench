import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { outlinePdf } from './fixtures/outline-pdf.mjs';

test('a local PDF search result opens its own upload and reflects its bookmark', async ({ page, request }, info) => {
  const prefix = 'Upload identity ' + info.project.name + ' ' + randomUUID().slice(0, 8);
  const uploaded: string[] = [];
  for (const suffix of ['one', 'two']) {
    const title = prefix + ' ' + suffix;
    const response = await request.post('/api/upload', {
      multipart: { file: { name: title + '.pdf', mimeType: 'application/pdf', buffer: outlinePdf({ firstPageText: title }) } },
    });
    expect(response.ok()).toBeTruthy();
    const { paper } = await response.json();
    expect(paper.url).toBeFalsy();
    uploaded.push(paper.id);
  }
  const { papers } = await (await request.get('/api/papers')).json();
  const candidates = papers.filter((p: { id: string }) => uploaded.includes(p.id));
  const target = candidates[1];
  await page.goto('/en/');
  await page.getByRole('button', { name: 'Local library', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Search papers or paste a URL' });
  await search.fill(prefix);
  await search.press('Enter');
  await expect(page.getByRole('button', { name: 'Clear search' })).toBeVisible();
  const card = page.locator('.paper-card').filter({ has: page.getByRole('heading', { name: target.title, exact: true }) });
  await card.getByRole('heading').click();
  await expect(page).toHaveURL(new RegExp('paper=' + target.id));
  await page.goBack();
  await search.fill(prefix);
  await search.press('Enter');
  await expect(page.getByRole('button', { name: 'Clear search' })).toBeVisible();
  const bookmark = card.getByRole('button', { name: 'Add to favorites', exact: true });
  await bookmark.click();
  await card.getByRole('button', { name: 'Remove from favorites', exact: true }).click();
  await expect(bookmark).toBeVisible();
});

test('a short window can scroll to navigation settings and leave the guide', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto('/en/?view=library');
  const rail = page.getByRole('navigation', { name: 'Main navigation' });
  await rail.hover();
  await page.mouse.wheel(0, 900);
  const theme = rail.getByRole('button', { name: 'Switch to dark theme', exact: true });
  await expect(theme).toBeInViewport({ ratio: 1 });
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await rail.getByRole('button', { name: 'Getting started' }).click();
  await expect(page.locator('.onboarding-card')).toBeVisible();
  await rail.getByRole('button', { name: 'Research assistant', exact: true }).click();
  await expect(page.locator('.research-page')).toBeVisible();
  await expect(page.locator('.onboarding-card')).toHaveCount(0);
});

test('switching source during the first search supersedes its results and warnings', async ({ page }) => {
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/search?**', async route => {
    if (new URL(route.request().url()).searchParams.get('source') === 'all') {
      await hold;
      return route.fulfill({ json: { papers: [], warnings: ['Earlier remote search warning'] } });
    }
    return route.fulfill({ json: { papers: [{ id: 'local-match', title: 'Current local match', authors: [] }] } });
  });
  await page.goto('/en/');
  const search = page.getByRole('textbox', { name: 'Search papers or paste a URL' });
  await search.fill('matches');
  const started = page.waitForRequest(r => r.url().includes('/api/search?'));
  await search.press('Enter');
  await started;
  try {
    await page.getByRole('button', { name: 'Local library', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Current local match' })).toBeVisible();
  } finally { finish(); }
  await expect(page.getByText('Earlier remote search warning')).toHaveCount(0);
});

test('opening and refreshing the research URL restores the active conversation and its draft', async ({ page }) => {
  await page.route('**/api/chats', route => route.fulfill({ json: { conversationId: 'research-session', messages: [
    { id: 'saved-answer', role: 'assistant', content: 'Saved library answer', createdAt: '2026-01-15T12:00:00Z' },
  ] } }));
  await page.goto('/en/?view=research');
  await expect(page.locator('.conversation')).toContainText('Saved library answer');
  const composer = page.locator('.composer textarea');
  await composer.fill('Continue comparing these results');
  await page.reload();
  await expect(page.locator('.conversation')).toContainText('Saved library answer');
  await expect(composer).toHaveValue('Continue comparing these results');
});

test('reader and PDF still open when browser preference storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Storage disabled', 'SecurityError'); } });
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/en/?demo=1&paper=demo-evidence-paper');
  await expect(page.locator('.reading-prose')).toBeVisible();
  await page.getByRole('tab', { name: 'Paper', exact: true }).click();
  await expect(page.locator('[data-pdf-page="1"] canvas[data-rendered="true"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('narrow usage header fits and an empty period leads with the empty state', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/api/usage?**', async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ json: { ...data, requests: 0, recent: [], byModel: [], byProfile: [], byOperation: [], daily: [] } });
  });
  for (const locale of ['en', 'zh']) {
    await page.goto('/' + locale + '/?view=usage');
    await expect(page.locator('.usage-empty h2')).toBeInViewport();
    await expect(page.locator('.usage-dashboard')).toHaveCount(0);
    const refresh = page.getByRole('button', {name: locale === 'en' ? 'Refresh' : '刷新', exact: true});
    await expect(refresh).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }
});
