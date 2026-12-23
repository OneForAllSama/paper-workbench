import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHtml } from '../server/html-document.mjs';
import { Ingestor } from '../server/ingest.mjs';
import { parseWebSearch } from '../server/question-agent.mjs';

test('HTML lookup returns detached, independent documents and preserves title/body boundaries', () => {
  const doc = parseHtml('<title>Paper &amp; notes</title><body><main>A <b>result</b></main>');
  assert.equal(doc.defaultView, null);
  assert.equal(doc.title, 'Paper & notes');
  assert.equal(doc.body.textContent, 'A result');
  assert.equal(parseHtml('Other').querySelector('main'), null);
});

test('arXiv HTML fallback keeps author order and reads title and abstract when the feed is unavailable', async () => {
  const ingest = new Ingestor('/unused', async url => {
    if (url !== 'https://arxiv.org/abs/2312.06635v6') throw new Error('offline fixture');
    return {buffer: Buffer.from(`
      <meta name="citation_author" content="Ada">
      <meta name="citation_author" content="Bo">
      <meta name="citation_affiliation" content="Sample lab">
      <meta name="citation_date" content="2024-02-03">
      <h1 class="title"><span>Title:</span> A &amp; B</h1>
      <blockquote class="abstract"><span>Abstract:</span> A <em>short</em> summary</blockquote>
    `)};
  });
  const paper = await ingest.importArxiv('2312.06635v6');
  assert.equal(paper.title, 'A & B');
  assert.equal(paper.abstract, 'A short summary');
  assert.deepEqual(paper.authors, ['Ada', 'Bo']);
  assert.deepEqual(paper.institutions, ['Sample lab']);
  assert.equal(paper.publishedAt, '2024-02-03');
  assert.equal(paper.metadataOnly, true);
});

test('web search skips missing links, strips fragments and deduplicates the results', () => {
  const item = '<div class="result"><a class="result__a" href="https://example.org/p#section">A <b>paper</b></a></div>';
  const html = '<div class="result"><a class="result__a">Missing link</a></div>' + item + item;
  assert.deepEqual(parseWebSearch(html), [{ title: 'A paper', url: 'https://example.org/p', snippet: '' }]);
});
