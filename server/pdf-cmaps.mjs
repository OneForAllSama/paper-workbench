import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';

const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
export const cMapUrl = path.join(root, 'cmaps/');
export const standardFontDataUrl = path.join(root, 'standard_fonts/');
export const wasmUrl = path.join(root, 'wasm/');

// The bundled pdf-parse 1.x reader requires a factory instead of a CMap URL.
export class LocalCMapReader {
  async fetch({name}) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error('Invalid PDF character map name.');
    }
    const bytes = await readFile(path.join(cMapUrl, name + '.bcmap'));
    return {cMapData: new Uint8Array(bytes), compressionType: 1}; // PDF.js BINARY
  }
}
