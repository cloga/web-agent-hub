import { WIDTH, HEIGHT } from './visionCalibration.mjs';

const pixels = WIDTH * HEIGHT;
const std = (sum, squares, n) => Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2));
const luma = (rgb, i) => (77 * rgb[i] + 150 * rgb[i + 1] + 29 * rgb[i + 2]) / 256;

function checkFrame(rgb) {
  if (!(rgb instanceof Uint8Array) || rgb.length !== pixels * 3) throw new Error('Expected RGB24 frame');
}

export function inspectFrameQuality(rgb) {
  checkFrame(rgb);
  let sum = 0, squares = 0, hash = 0x811c9dc5;
  for (let i = 0; i < rgb.length; i += 3 * 7) {
    const v = luma(rgb, i);
    sum += v;
    squares += v * v;
    for (let j = i; j < i + 3; j++) hash = Math.imul(hash ^ rgb[j], 0x01000193);
  }
  const n = Math.ceil(pixels / 7), mean = sum / n, stdDev = std(sum, squares, n);
  const frameQuality = mean < 16 ? 'dark' : mean > 242 ? 'washed_out' : stdDev < 4 ? 'uniform' : 'ok';
  return { frameQuality, mean, stdDev, frameHash: hash >>> 0 };
}

function rowRun(rgb, y, row, light) {
  let sum = 0, squares = 0;
  for (let x = 0; x < WIDTH; x++) {
    const value = luma(rgb, (y * WIDTH + x) * 3);
    row[x] = light ? 255 - value : value;
    sum += row[x];
    squares += row[x] ** 2;
  }
  const contrast = Math.min(50, Math.max(14, 1.2 * std(sum, squares, WIDTH)));
  const threshold = sum / WIDTH - contrast;
  let best, start = 0;
  for (let x = 0; x <= WIDTH; x++) {
    if (row[x] < threshold) continue;
    const width = x - start;
    if (width >= 4 && width <= 32 && width > (best?.width ?? 0)) {
      best = { start, width, x: start + width / 2 };
    }
    start = x + 1;
  }
  return best;
}

export function detectLane(rgb, { polarity = 'dark' } = {}) {
  checkFrame(rgb);
  if (!['dark', 'light'].includes(polarity)) throw new Error('Invalid tape polarity');
  const row = new Float32Array(WIDTH), runs = [];
  for (let y = 92; y <= 176; y++) runs[y] = rowRun(rgb, y, row, polarity === 'light');
  function band(top, bottom) {
    const xs = runs.slice(top, bottom + 1).filter(Boolean).map(run => run.x).sort((a, b) => a - b);
    const median = xs[Math.floor(xs.length / 2)];
    const coherent = xs.filter(x => Math.abs(x - median) <= 14);
    return coherent.length >= (bottom - top + 1) * 0.6 ? median : null;
  }
  const nearX = band(142, 162), midX = band(118, 138), farX = band(96, 114);
  const detectedBands = [nearX, midX, farX].filter(x => x !== null).length;
  const x = nearX !== null && midX !== null ? 0.65 * nearX + 0.35 * midX : nearX ?? midX ?? farX ?? WIDTH / 2;
  const slope = (nearX ?? midX ?? x) - (farX ?? midX ?? x);
  const inconsistent = detectedBands === 3 && Math.abs(nearX + farX - 2 * midX) >= 16;
  const confidence = inconsistent ? 0.3 : detectedBands / 3;
  const trackable = nearX !== null && confidence >= 0.65;
  const mask = new Uint8Array(pixels);
  if (trackable) {
    // Near-to-mid spans 24 rows, not the 47 rows from near to far.
    const dx = slope / (farX === null ? 24 : 47);
    // Grow only from measured bands, never across a gap into a disconnected object.
    for (const direction of [1, -1]) {
      let previous;
      for (let y = direction === 1 ? 92 : 176; y >= 92 && y <= 176; y += direction) {
        const run = runs[y];
        const inBand = (y >= 142 && y <= 162) || (midX !== null && y >= 118 && y <= 138)
          || (farX !== null && y >= 96 && y <= 114);
        const aligned = run && Math.abs(run.x - (nearX + (y - 152) * dx)) <= 8;
        const connected = run && previous && Math.abs(run.x - previous.x) <= 8
          && Math.abs(run.width - previous.width) <= 4;
        if (!(inBand && aligned) && !(connected && (aligned || y > 152))) {
          previous = undefined;
          continue;
        }
        const start = y * WIDTH + run.start;
        mask.fill(1, start, start + run.width);
        previous = run;
      }
    }
  }
  return { nearX, midX, farX, errorX: x / (WIDTH / 2) - 1, slope, detectedBands, confidence, trackable, mask };
}

export function sampleFloor(rgb, mask) {
  checkFrame(rgb);
  let r = 0, g = 0, b = 0, squares = 0, count = 0;
  for (let y = 158; y <= 176; y++) {
    for (let x = 104; x < 216; x++) {
      const p = y * WIDTH + x, i = p * 3;
      if (mask?.[p]) continue;
      r += rgb[i];
      g += rgb[i + 1];
      b += rgb[i + 2];
      squares += rgb[i] ** 2 + rgb[i + 1] ** 2 + rgb[i + 2] ** 2;
      count++;
    }
  }
  if (!count) throw new Error('Missing floor reference');
  const mean = [r / count, g / count, b / count];
  const spread = Math.sqrt(Math.max(0, (squares / count - mean.reduce((s, v) => s + v * v, 0)) / 3));
  return { mean, spread };
}

function gradient(rgb, i, j) {
  return Math.max(Math.abs(rgb[i] - rgb[j]), Math.abs(rgb[i + 1] - rgb[j + 1]), Math.abs(rgb[i + 2] - rgb[j + 2]));
}

export function detectFreeSpace(rgb, { floorModel, ignoreLaneMask: mask, edgeThreshold = 28 } = {}) {
  checkFrame(rgb);
  const { mean, spread } = floorModel ?? sampleFloor(rgb, mask);
  if (!Array.isArray(mean) || mean.length !== 3 || !mean.every(v => Number.isFinite(v) && v >= 0 && v <= 255)
    || !Number.isFinite(spread) || spread < 0 || !Number.isFinite(edgeThreshold) || edgeThreshold <= 0) {
    throw new Error('Invalid floor model or edge threshold');
  }
  const floorConfidence = Math.max(0, 1 - spread / 50);
  const tolerance = Math.min(58, 26 + 2 * spread);
  function scan(x0, x1, y0, y1) {
    let count = 0, different = 0, edges = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = y * WIDTH + x, i = p * 3;
        if (mask?.[p]) continue;
        count++;
        if (Math.abs(rgb[i] - mean[0]) > tolerance || Math.abs(rgb[i + 1] - mean[1]) > tolerance
          || Math.abs(rgb[i + 2] - mean[2]) > tolerance) different++;
        if ((!mask?.[p - 1] && gradient(rgb, i, i - 3) > edgeThreshold)
          || (!mask?.[p - WIDTH] && gradient(rgb, i, i - WIDTH * 3) > edgeThreshold)) edges++;
      }
    }
    const colorRatio = different / count, edgeRatio = edges / count;
    return { colorRatio, edgeRatio, blocked: !count || colorRatio >= 0.075 || edgeRatio >= 0.035 };
  }
  function sector(x0, x1) {
    const near = scan(x0, x1, 128, 163), mid = scan(x0, x1, 92, 128);
    return { near, mid, blocked: near.blocked || mid.blocked };
  }
  const sectors = { left: sector(8, 104), center: sector(104, 216), right: sector(216, 312) };
  const { left, center, right } = sectors;
  let recommendedDetour = 'none';
  if (center.blocked && floorConfidence >= 0.5) {
    if (!left.blocked && (right.blocked || left.mid.colorRatio <= right.mid.colorRatio)) recommendedDetour = 'left';
    else if (!right.blocked) recommendedDetour = 'right';
  }
  return { sectors, centerNearBlocked: center.near.blocked, centerMidBlocked: center.mid.blocked,
    recommendedDetour, floorConfidence };
}
