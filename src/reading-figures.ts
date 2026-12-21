import { fromMarkdown } from 'mdast-util-from-markdown';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import type { Nodes } from 'mdast';

/** Labels come from saved source metadata, never the figure's UUID or its array position. */
export function sourceFigureLabel(figure: {label?: string; caption?: string; page: number}, language: string): string {
  const english = language.startsWith('en');
  const explicit = figure.label?.trim();
  const text = explicit || figure.caption?.trim() || '';
  const prefix = /^(figure|fig\.?|table|图|表)\s*/i.exec(text);
  const number = prefix && /^((?:[A-Za-z]\.?)?\d+(?:\.\d+)*(?:[A-Za-z])?|[IVXLCDM]+)(?=$|[\s.:：、()[\]\-—])/.exec(text.slice(prefix[0].length));
  const label = prefix && number
    ? `${/^(?:table|表)$/i.test(prefix[1]) ? (english ? 'Table' : '表') : (english ? 'Figure' : '图')} ${number[1]}`
    : explicit || (english ? 'Source figure' : '图表');
  return `${label} · p.${figure.page}`;
}

/** Figure directives are prose, never examples inside code, math or raw HTML. */
export function readingFigureSlots(markdown: string): { id: string; start: number; end: number }[] {
  if (!/^:::figure[ \t]+[\w-]+[ \t]*$/m.test(markdown)) return [];
  const tree = fromMarkdown(markdown, {extensions:[math()], mdastExtensions:[mathFromMarkdown()]});
  const protectedSpans: {start:number;end:number}[] = [];
  function visit(node: Nodes) {
    if (['code','inlineCode','math','inlineMath','html'].includes(node.type)) {
      if (node.position) protectedSpans.push({start:node.position.start.offset!,end:node.position.end.offset!});
    } else if ('children' in node) node.children.forEach(visit);
  }
  visit(tree);
  return [...markdown.matchAll(/^:::figure[ \t]+([\w-]+)[ \t]*$/gm)]
    .filter(match=>!protectedSpans.some(span=>match.index!>=span.start&&match.index!<span.end))
    .map(match=>({id:match[1],start:match.index!,end:match.index!+match[0].length}));
}

export type FigureReading = { metric: string; condition: string; value: string };
type FigureIdentity = {page: number; caption?: string; label?: string; crop?: object; source?: {pdfRevision?: string}};

/** A plain Markdown table remains usable in exported text. Only consume it when
 * every row names the exact numbered figure/table and page next to the slot.
 * Never infer measurements or source pages from nearby prose or citation titles. */
export function boundReadings(tail: string, figure: FigureIdentity) {
  if (!figure.crop || !Number.isSafeInteger(figure.page) || figure.page < 1) return;
  const identity = (label: string) => label.normalize("NFKC").trim().toLowerCase()
    .replace(/^(?:figure|fig\.?|图)\s*/i, "fig").replace(/^(?:table|表)\s*/i, "tab")
    .replace(/\s*[,·，]\s*|\s+/g, "").replace(/第(\d+)页$/, "p.$1");
  const expected = identity(sourceFigureLabel(figure, "en"));
  if (!/^(?:fig|tab)(?:[a-z]\.?\d[\d.]*[a-z]?|\d[\d.]*[a-z]?|[ivxlcdm]+)p\.\d+$/.test(expected)) return;
  const lead = /^[ \t]*\r?\n(?:[ \t]*\r?\n)+/.exec(tail)?.[0];
  if (!lead) return;
  const lines = tail.slice(lead.length, lead.length + 24001).split("\n", 27);
  function cells(line: string) {
    if (!/^\|[^\n]*\|\s*$/.test(line)) return [];
    return line.trim().slice(1,-1).split("|").map(s => s.trim());
  }
  const header = cells(lines[0]).join("|").toLowerCase();
  if (header !== "指标|条件|读数|出处" && header !== "metric|condition|value|source") return;
  const rule = cells(lines[1] || "");
  if (rule.length !== 4 || rule.some(s => !/^:?-{3,}:?$/.test(s))) return;
  const rows: FigureReading[] = [];
  let length = lead.length + lines[0].length + lines[1].length + 1;
  for (const line of lines.slice(2)) {
    if (!line.trim()) break;
    const fields = cells(line);
    if (fields.length !== 4 || fields.some(s => !s || s.length>160 || /[<>\[\]\\`]/.test(s))) return;
    const [metric, condition, value, source] = fields;
    if (rows.length>=24 || !/\d/.test(value) || identity(source) !== expected) return;
    rows.push({metric,condition,value});
    length += line.length + 1;
  }
  if (!rows.length || (length < tail.length && !/^\n(?:[ \t]*\r?\n|\s*$)/.test(tail.slice(length)))) return;
  return {rows, length};
}
