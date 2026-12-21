import {literalOffsets,isTextItem,normalizeWithOffsets,indexPdfTextPage} from '../shared/pdf-text.mjs';
export {indexPdfTextPage} from '../shared/pdf-text.mjs';
import type { PDFDocumentProxy } from "pdfjs-dist";

type TextItem = { str: string; hasEOL?: boolean; width?: number; height?: number; transform?: number[] };
type TextRun = { itemIndex: number; start: number; end: number };
export type PdfIndexedPage = { page: number; text: string; starts: Uint32Array; ends: Uint32Array; runs: TextRun[] };
export type PdfSearchIndex = { pages: PdfIndexedPage[]; pageCount: number; indexed: number; failedPages: number[] };
export type PdfSearchRange = { itemIndex: number; start: number; end: number };
export type PdfSearchMatch = { key: string; page: number; index: number; total: number; query: string; ranges: PdfSearchRange[] };
export type PdfSearchRect = { x: number; y: number; width: number; height: number };

function aborted(signal?: AbortSignal) {
  if (signal?.aborted) { const error = new Error("PDF search indexing cancelled."); error.name = "AbortError"; throw error; }
}

/** Read every local PDF page, independently of which canvases are rendered. */
export async function buildPdfSearchIndex(document: Pick<PDFDocumentProxy, "numPages" | "getPage">, options: {
  signal?: AbortSignal;
  onProgress?: (index: PdfSearchIndex) => void;
} = {}): Promise<PdfSearchIndex> {
  const index: PdfSearchIndex = { pages: [], pageCount: document.numPages, indexed: 0, failedPages: [] };
  for (let page = 1; page <= document.numPages; page++) {
    aborted(options.signal);
    try {
      const source = await document.getPage(page); aborted(options.signal);
      const content = await source.getTextContent(); aborted(options.signal);
      index.pages.push(indexPdfTextPage(content.items, page));
    } catch (error) {
      aborted(options.signal);
      if ((error as Error)?.name === "AbortError") throw error;
      index.failedPages.push(page);
    }
    index.indexed = page;
    options.onProgress?.({ ...index, pages: [...index.pages], failedPages: [...index.failedPages] });
  }
  return index;
}

export function searchPdfText(index: PdfSearchIndex, query: string, limit = 5000, overlap = false): { matches: PdfSearchMatch[]; truncated: boolean } {
  const normalized = normalizeWithOffsets(query).text.trim();
  const matches: PdfSearchMatch[] = [];
  if (!normalized) return { matches, truncated: false };
  let truncated = false;
  outer: for (const page of index.pages) {
    for (const found of literalOffsets(page.text, normalized, overlap)) {
      if (matches.length >= limit) { truncated = true; break outer; }
      const start = page.starts[found], end = page.ends[found + normalized.length - 1];
      const ranges = page.runs.filter(run => run.end > start && run.start < end).map(run => ({
        itemIndex: run.itemIndex, start: Math.max(start, run.start) - run.start, end: Math.min(end, run.end) - run.start,
      })).filter(range => range.end > range.start);
      matches.push({ key: `${page.page}:${found}:${normalized}`, page: page.page, index: matches.length, total: 0, query, ranges });
    }
  }
  matches.forEach(match => { match.total = matches.length; });
  return { matches, truncated };
}

// Source validation counts overlapping occurrences just like the server.
export function citationMatches(page: PdfIndexedPage, quote: string) {
  return searchPdfText({pages:[page], pageCount:1, indexed:1, failedPages:[]}, quote, 2, true).matches;
}

/** Call after TextLayer.render(); raw item indices include marked-content items. */
export function bindPdfTextLayerItems(textDivs: readonly HTMLElement[], items: readonly unknown[]): void {
  let textIndex = 0;
  items.forEach((item, itemIndex) => {
    if (!isTextItem(item)) return;
    const span = textDivs[textIndex++];
    if (span) span.dataset.pdfTextItemIndex = String(itemIndex);
  });
}

function textPosition(element: HTMLElement, offset: number): { node: Text; offset: number } | undefined {
  const walker = element.ownerDocument.createTreeWalker(element, 4 /* SHOW_TEXT */);
  let remaining = offset, last: Text | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text; last = text;
    if (remaining <= text.data.length) return { node: text, offset: remaining };
    remaining -= text.data.length;
  }
  return last ? { node: last, offset: last.data.length } : undefined;
}

/** Measure only: never replace text spans or modify the user's Selection. */
export function highlightPdfSearchMatch(container: HTMLElement, match: PdfSearchMatch): { rects: PdfSearchRect[]; firstRect?: DOMRect } {
  const bounds = container.getBoundingClientRect(), rects: PdfSearchRect[] = [];
  let firstRect: DOMRect | undefined;
  if (!bounds.width || !bounds.height) return { rects };
  const spans = new Map(Array.from(container.querySelectorAll<HTMLElement>("[data-pdf-text-item-index]")).map(span => [Number(span.dataset.pdfTextItemIndex), span]));
  for (const binding of match.ranges) {
    const span = spans.get(binding.itemIndex);
    if (!span) continue;
    const start = textPosition(span, binding.start), end = textPosition(span, binding.end);
    if (!start || !end) continue;
    const range = container.ownerDocument.createRange();
    range.setStart(start.node, start.offset); range.setEnd(end.node, end.offset);
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width <= .1 || rect.height <= .1) continue;
      const left = Math.max(bounds.left, rect.left), right = Math.min(bounds.right, rect.right);
      const top = Math.max(bounds.top, rect.top), bottom = Math.min(bounds.bottom, rect.bottom);
      if (right <= left || bottom <= top) continue;
      firstRect ||= rect;
      rects.push({ x: (left - bounds.left) / bounds.width, y: (top - bounds.top) / bounds.height, width: (right - left) / bounds.width, height: (bottom - top) / bounds.height });
    }
  }
  return { rects, firstRect };
}
