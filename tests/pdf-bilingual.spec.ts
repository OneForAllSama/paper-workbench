import { expect, test } from "@playwright/test";

test("mixed PDF search shows matched terms, supports exact mode and keeps highlights on the source page", async ({ page, request }, info) => {
  const renderer = await page.context().newPage();
  await renderer.setContent(`<html><head><title>Bilingual PDF ${info.project.name}</title>
    <style>section{break-before:page} p{font:16px Georgia}</style></head><body>
    <p>Fine-tuning alone is described here.</p>
    <section><p>Fine-tuning and linear probing are compared here.</p></section>
  </body></html>`);
  const buffer = await renderer.pdf({format: "A4"});
  await renderer.close();
  const upload = await request.post("/api/upload", {
    multipart: { file: { name: "bilingual.pdf", mimeType: "application/pdf", buffer } },
  });
  expect(upload.ok()).toBeTruthy();
  const { paper } = await upload.json();
  await page.goto(`/zh/?paper=${paper.id}`);
  for (const name of ["关闭助手", "关闭笔记"]) {
    const close = page.getByRole("button", { name, exact: true });
    if (await close.isVisible()) await close.click();
  }
  await page.getByRole("tab", { name: "论文", exact: true }).click();
  await page.getByRole("button", { name: "查找 PDF 正文", exact: true }).click();
  const bar = page.getByRole("search", {name: "PDF 正文查找"});
  const query = bar.getByRole("searchbox");
  await query.fill("微调 linear probing");
  await expect(bar.locator(".pdf-search-word strong")).toHaveText("fine-tuning");
  await expect(page.locator('[data-pdf-page="2"] .pdf-search-highlight').first()).toBeVisible();
  await query.press("Enter");
  await expect(bar.locator(".pdf-search-word strong")).toHaveText("linear probing");
  await bar.getByRole("button", {name:"精确查找", exact:true}).click();
  await expect(bar.getByText("可提取文字中没有匹配结果", {exact:true})).toBeVisible();
  await expect(page.locator(".pdf-search-highlight")).toHaveCount(0);
  await bar.getByRole("button", {name:"中英混搜", exact:true}).click();
  await bar.locator(".pdf-search-terms button").filter({hasText:"fine-tuning"}).click();
  await expect(query).toHaveValue("fine-tuning");
  await expect(bar.getByRole("button", {name:"精确查找", exact:true})).toHaveAttribute("aria-pressed","true");
  await expect(bar.locator(".pdf-search-count")).toHaveText("1 / 2");
  expect(await bar.evaluate(node=>node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await query.press("Escape");
  await expect(bar).toHaveCount(0);
});

test("a bilingual body hit keeps its PDF page when bookmarked or switching search modes", async ({ page, request }, info) => {
  const renderer = await page.context().newPage();
  const title = "Search page " + info.project.name;
  await renderer.setContent('<title>' + title + '</title><p>Study of a synthetic image dataset with an isolated evaluation.</p>' +
    '<p style="break-before:page">Fine-tuning and linear probing. Accuracy reached 93.2%.</p>');
  const buffer = await renderer.pdf({format: "A4"});
  await renderer.close();
  const upload = await request.post("/api/upload", {
    multipart: { file: { name: "body-search.pdf", mimeType: "application/pdf", buffer } },
  });
  expect(upload.ok()).toBeTruthy();
  const { paper } = await upload.json();
  const results = await request.get("/api/search", {params:{source:"local",q:"3.2%"}});
  expect((await results.json()).papers.some((item: {id:string}) => item.id === paper.id)).toBe(false);

  await page.goto("/en/");
  await page.getByRole("button", {name:"Local library",exact:true}).click();
  const search = page.getByRole("textbox", {name:"Search papers or paste a URL"});
  await search.fill("微调 linear probing");
  await search.press("Enter");
  const card = page.locator(".paper-card").filter({has:page.getByRole("heading",{name:paper.title,exact:true})});
  const hit = card.locator(".local-body-hit");
  await expect(hit).toContainText("Open page 2");
  const mixed = page.getByRole("checkbox", {name:"Bilingual local search"});
  await mixed.uncheck();
  await expect(page.locator(".loading-state")).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await mixed.check();
  await expect(hit).toBeVisible();
  await card.getByRole("button", {name:"Add to favorites",exact:true}).click();
  await expect(card.getByRole("button",{name:"Remove from favorites",exact:true})).toBeVisible();
  await expect(hit).toContainText("Open page 2");
  await hit.click();
  await expect(page.getByLabel("PDF page number", {exact:true})).toHaveValue("2");
  await expect(page.locator('[data-pdf-page="2"] canvas[data-rendered="true"]').first()).toBeVisible();
});
