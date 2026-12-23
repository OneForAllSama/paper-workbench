import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let parser;

// Load the DOM only on the first HTML lookup. Each parse produces a separate
// document without a browsing context, script execution or subresource loads.
export function parseHtml(html) {
  if (!parser) {
    const { JSDOM } = require('jsdom');
    const { DOMParser } = new JSDOM().window;
    parser = new DOMParser();
  }
  return parser.parseFromString(html, 'text/html');
}
