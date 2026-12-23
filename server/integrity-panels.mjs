// Work on a bounded, rendered figure. A cut is evidence of layout only, never
// an assertion about an author's panel labels or the content of either side.
const MIN_SIDE = 32;
const MAX_PANELS = 16;

// A narrow gap, or even a direct join between two photos, may shift by a
// couple of pixels across a scan. Vote for a seam when the local jump stands
// out from the texture on both sides. Count votes along the entire line, so
// lines drawn in a small part of an image do not partition the whole figure.
function spans(gray, start, stride, step, length, breadth) {
  const white = new Uint16Array(length);
  const black = new Uint16Array(length);
  const votes = new Uint16Array(length);
  const edges = new Uint16Array(length);
  const delta = new Uint8Array(length);
  for (let j = 0; j < breadth; j++, start += step) {
    for (let i = 0, k = start; i < length; i++, k += stride) {
      if (gray[k] >= 244) white[i]++;
      if (gray[k] <= 11) black[i]++;
      if (i) {
        delta[i] = Math.abs(gray[k] - gray[k - stride]);
        if (delta[i] > 12) edges[i]++;
      }
    }
    for (let i = 11; i < length - 10; i++) {
      const peak = Math.max(delta[i - 2], delta[i - 1], delta[i], delta[i + 1], delta[i + 2]);
      if (peak <= 12) continue;
      let background = 0;
      for (let d = 4; d <= 10; d++) background += delta[i - d] + delta[i + d];
      if (peak > 3.5 * background / 14) votes[i]++;
    }
  }

  const result = [];
  const blank = i => Math.max(white[i], black[i]) >= breadth * 0.97;
  // Short strips have fewer voters, so require more agreement there.
  const threshold = breadth * (breadth < MIN_SIDE * 3 ? 0.60 : 0.52);
  // A pixel grid can create a jump every few pixels. When joins are denser
  // than the smallest possible panels, trust explicit gutters on this axis.
  let joins = 0;
  for (let i = 1; i < length; i++) if (votes[i] >= threshold && votes[i-1] < threshold) joins++;
  const seam = i => joins <= Math.ceil(length / MIN_SIDE) && votes[i] >= threshold;
  let from = 0;
  for (let i = 0; i < length;) {
    if (blank(i)) {
      const begin = i;
      while (i < length && blank(i)) i++;
      if (begin - from >= MIN_SIDE) result.push([from, begin]);
      from = i;
    } else if (seam(i)) {
      let best = i;
      while (i < length && seam(i) && !blank(i)) {
        if (votes[i] + edges[i] > votes[best] + edges[best]) best = i;
        i++;
      }
      // Prefer an actual gutter over votes from its near edge.
      if (blank(i) || blank(i + 1)) continue;
      if (best - from >= MIN_SIDE && length - best >= MIN_SIDE) {
        result.push([from, best]);
        from = best;
      }
    } else i++;
  }
  if (length - from >= MIN_SIDE) result.push([from, length]);
  return result;
}

// Sparse text, plot axes and flat fills often have the same gutters as
// photographs. Require midtones and texture distributed across the crop.
function textured(gray, stride, {x, y, width, height}) {
  if (Math.max(width, height) > 4 * Math.min(width, height)) return false;
  let light = 0;
  const cells = new Uint32Array(16);
  for (let j = 1; j < height; j++) {
    for (let i = 1, k = (y + j) * stride + x + 1; i < width; i++, k++) {
      const v = gray[k];
      if (v > 228) light++;
      if (v > 243 || v < 12) continue;
      if (Math.abs(v - gray[k - 1]) + Math.abs(v - gray[k - stride]) > 4) {
        cells[Math.floor(j * 4 / height) * 4 + Math.floor(i * 4 / width)]++;
      }
    }
  }
  if (light > width * height * 0.40) return false;
  return cells.filter(n => n > width * height / 16 * 0.12).length >= 10;
}

export function splitPanels({width, height, data}, onTruncate) {
  if (width < MIN_SIDE || height < MIN_SIDE || width > 1024 || height > 1024 ||
      !Number.isInteger(width) || !Number.isInteger(height) || data?.length !== width * height * 4) return [];
  const gray = new Uint8Array(width * height);
  for (let i = 0, k = 0; i < gray.length; i++, k += 4) {
    const luma = (77 * data[k] + 150 * data[k + 1] + 29 * data[k + 2]) >> 8;
    gray[i] = 255 - (255 - luma) * data[k + 3] / 255;
  }
  // Resolve columns independently for each row so widths and counts can
  // change down the page. Return nonoverlapping crops in reading order.
  const panels = [];
  for (const [y, bottom] of spans(gray, 0, width, 1, height, width)) {
    for (const [x, right] of spans(gray, y * width, 1, width, width, bottom - y)) {
      const rect = {x, y, width: right - x, height: bottom - y};
      if (Math.min(rect.width, rect.height) < Math.max(width, height) / 20 || !textured(gray, width, rect)) continue;
      if (panels.length === MAX_PANELS) {
        onTruncate?.();
        return panels;
      }
      panels.push(rect);
    }
  }
  return panels.length > 1 ? panels : [];
}
