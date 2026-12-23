import test from 'node:test';
import assert from 'node:assert/strict';
import {splitPanels} from '../server/integrity-panels.mjs';

function figure(width, height, background = 255) {
  const data = new Uint8ClampedArray(width * height * 4);
  function paint(x, y, w, h, value) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const v = typeof value === 'function' ? value(i, j) : value;
      const k = ((y + j) * width + x + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = v;
      data[k + 3] = 255;
    }
  }
  paint(0, 0, width, height, background);
  return {width, height, data, paint};
}

const texture = base => (x, y) => base + (x * 7 + y * 13 + x * y) % 19;
function grid(cols, rows, background = 255) {
  const img = figure(cols * 76 + 4, rows * 66 + 4, background);
  const boxes = [];
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const x = col * 76 + 4, y = row * 66 + 4;
    img.paint(x, y, 72, 62, texture(110));
    boxes.push({x, y, width: 72, height: 62});
  }
  return {img, boxes};
}

test('detects both light and dark gutters, excluding borders in reading order', () => {
  for (const background of [255, 0]) {
    const {img, boxes} = grid(2, 2, background);
    assert.deepEqual(splitPanels(img), boxes);
  }
});

test('locates abutting photos with different column layouts and ignores the caption', () => {
  const img = figure(240, 212);
  const boxes = [
    {x: 0, y: 0, width: 120, height: 90}, {x: 120, y: 0, width: 120, height: 90},
    {x: 0, y: 90, width: 80, height: 72}, {x: 80, y: 90, width: 80, height: 72},
    {x: 160, y: 90, width: 80, height: 72},
  ];
  boxes.forEach(({x, y, width, height}, i) => img.paint(x, y, width, height, texture([40, 100, 160, 210, 40][i])));
  for (let i = 8; i < 230; i += 16) img.paint(i, 174, 9, 14, 30);
  assert.deepEqual(splitPanels(img), boxes);
});

test('does not segment an isolated photo, sparse axes or invalid input', () => {
  assert.deepEqual(splitPanels(grid(1, 1).img), []);
  const img = figure(240, 160);
  for (const x of [10, 130]) {
    img.paint(x, 12, 2, 120, 40);
    img.paint(x, 132, 90, 2, 40);
    for (let k = 0; k < 80; k++) img.paint(x + k, 115 - k, 2, 3, 90);
  }
  assert.deepEqual(splitPanels(img), []);
  assert.deepEqual(splitPanels({...img, width: 1025}), []);
  assert.deepEqual(splitPanels({...img, data: img.data.subarray(4)}), []);
});

test('reports truncation only when another eligible panel exists', () => {
  for (const rows of [4, 5]) {
    const {img, boxes} = grid(4, rows);
    let notices = 0;
    assert.deepEqual(splitPanels(img, () => notices++), boxes.slice(0, 16));
    assert.equal(notices, rows === 4 ? 0 : 1);
  }
});
