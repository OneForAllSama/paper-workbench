// Compare whole inferred panels in the PDF worker. Keep only small,
// normalized descriptors while walking pages. Pixels never enter JSON.
const side = 32;
const orientations = ['same', 'mirror-x', 'mirror-y', 'rotate-180'];

function descriptor({data, width}, box) {
  // Ignore borders and most corner labels. Area sampling reduces sensitivity
  // to JPEG noise and different raster sizes in two placements.
  const pixels = new Float32Array(side * side);
  const stepX = box.width * .8 / side, stepY = box.height * .8 / side;
  let sum = 0, sum2 = 0;
  for (let y = 0; y < side; y++) {
    const top = Math.round(box.y + .1 * box.height + y * stepY);
    const bottom = Math.max(top + 1, Math.round(box.y + .1 * box.height + (y + 1) * stepY));
    for (let x = 0; x < side; x++) {
      const left = Math.round(box.x + .1 * box.width + x * stepX);
      const right = Math.max(left + 1, Math.round(box.x + .1 * box.width + (x + 1) * stepX));
      let intensity = 0;
      for (let v = top; v < bottom; v++) for (let u = left; u < right; u++) {
        const i = (v * width + u) * 4;
        intensity += data[i] * .299 + data[i + 1] * .587 + data[i + 2] * .114;
      }
      const value = intensity / ((bottom - top) * (right - left));
      pixels[y * side + x] = value;
      sum += value;
      sum2 += value * value;
    }
  }
  const mean = sum / pixels.length;
  const std = Math.sqrt(Math.max(0, sum2 / pixels.length - mean * mean));
  if (std < 6) return null;
  // A blank background with an isolated common rule is weak evidence.
  let texture = 0;
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = (pixels[i] - mean) / std;
    if (i >= side && i % side && Math.abs(pixels[i] - pixels[i - 1]) +
        Math.abs(pixels[i] - pixels[i - side]) > .35) texture++;
  }
  return texture >= 70 ? pixels : null;
}

// Pearson correlation over the common interior for small border offsets.
// Test the unshifted orientation first and refine promising candidates only.
function correlation(a, b, transform, dx, dy) {
  let sumA = 0, sumB = 0, sumAA = 0, sumBB = 0, product = 0;
  const left = Math.max(0, -dx), right = Math.min(side, side - dx);
  const top = Math.max(0, -dy), bottom = Math.min(side, side - dy);
  const count = (right - left) * (bottom - top);
  for (let y = top; y < bottom; y++) {
    const row = (transform & 2 ? side - 1 - (y + dy) : y + dy) * side;
    for (let x = left; x < right; x++) {
      const u = a[y * side + x], v = b[row + (transform & 1 ? side - 1 - (x + dx) : x + dx)];
      sumA += u; sumB += v; sumAA += u * u; sumBB += v * v; product += u * v;
    }
  }
  const denom = Math.sqrt((sumAA - sumA * sumA / count) * (sumBB - sumB * sumB / count));
  return denom > 0 ? Math.min(1, (product - sumA * sumB / count) / denom) : 0;
}

export function panelComparison() {
  const regions = [], samples = [];
  let truncated = false;
  function add(image, raster, boxes) {
    const {width, height} = raster;
    const kept = boxes.slice(0, 16);
    if (boxes.length > kept.length) truncated = true;
    regions.push({image, boxes: kept.map(box => ({
      x: box.x / width, y: box.y / height, width: box.width / width, height: box.height / height,
    }))});
    for (const [index, box] of kept.entries()) {
      samples.push({location: {image, index}, aspect: box.width / box.height, pixels: descriptor(raster, box)});
    }
  }
  function finish() {
    const matches = [];
    // Always compare every eligible pair in all four orientations. Limit
    // extra offset searches on pathological sheets of near-identical tiles.
    let refinements = 4096, refinementLimited = false, checkedPairs = 0;
    const totalPairs = samples.length * Math.max(0, samples.length - 1) / 2;
    for (let i = 0; i < samples.length; i++) for (let j = i + 1; j < samples.length; j++) {
      const a = samples[i], b = samples[j];
      if (!a.pixels || !b.pixels || Math.abs(Math.log(a.aspect / b.aspect)) > .38) continue;
      checkedPairs++;
      let score = 0, transform;
      for (let flip = 0; flip < orientations.length; flip++) {
        // Descriptors already have zero mean and unit variance.
        let product = 0;
        const mask = (flip & 1 ? side - 1 : 0) | (flip & 2 ? side * (side - 1) : 0);
        for (let k = 0; k < a.pixels.length; k++) product += a.pixels[k] * b.pixels[k ^ mask];
        let value = Math.min(1, product / a.pixels.length);
        if (value >= .5 && value < .99) {
          if (refinements > 0) {
            refinements--;
            for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
              if (dx || dy) value = Math.max(value, correlation(a.pixels, b.pixels, flip, dx, dy));
            }
          } else refinementLimited = true;
        }
        if (value > score) { score = value; transform = orientations[flip]; }
      }
      if (score >= .82) {
        matches.push({a: a.location, b: b.location, score: Number(score.toFixed(4)), transform});
        if (matches.length >= 128) {
          matches.sort((a, b) => b.score - a.score);
          matches.length = 40;
          truncated = true;
        }
      }
    }
    matches.sort((a, b) => b.score - a.score);
    return {regions, checkedPairs, totalPairs, refinementLimited, truncated: truncated || matches.length > 40, matches: matches.slice(0, 40)};
  }
  return {add, finish, limit: () => { truncated = true; }};
}
