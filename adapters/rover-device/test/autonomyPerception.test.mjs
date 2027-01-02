import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDTH, HEIGHT } from '../src/visionCalibration.mjs';
import { detectLane, detectFreeSpace, inspectFrameQuality, sampleFloor } from '../src/autonomyPerception.mjs';

const blank = value => new Uint8Array(WIDTH * HEIGHT * 3).fill(value);
function rect(rgb, left, top, w, h, color) {
  for (let y = top; y < top + h; y++) {
    for (let x = left; x < left + w; x++) rgb.set(color, 3 * (y * WIDTH + x));
  }
}

test('sampled luma statistics and stable RGB digest distinguish covered, blown and uniform frames', () => {
  for (const [v, flag] of [[0, 'dark'], [255, 'washed_out'], [115, 'uniform']]) {
    assert.equal(inspectFrameQuality(blank(v)).frameQuality, flag);
  }
  const rgb = blank(80);
  rect(rgb, 0, 90, 320, 90, [160, 160, 160]);
  const q = inspectFrameQuality(rgb);
  assert.equal(q.frameQuality, 'ok');
  assert.ok(Math.abs(q.mean - 120) < 1 && Math.abs(q.stdDev - 40) < 1);
  assert.equal(q.frameHash, inspectFrameQuality(Buffer.from(rgb)).frameHash);
  rect(rgb, 0, 0, 40, 40, [60, 80, 110]);
  assert.notEqual(q.frameHash, inspectFrameQuality(rgb).frameHash);
});

test('adaptive lane bands reject shadows and thin noise; detect both tape polarities under changing light', () => {
  for (const [background, tape, polarity] of [[170, 40, 'dark'], [80, 20, 'dark'], [50, 180, 'light']]) {
    const rgb = blank(background), color = [tape, tape, tape];
    rect(rgb, 5, 92, 1, 80, color);
    rect(rgb, 35, 92, 80, 80, color);
    assert.equal(detectLane(rgb, { polarity }).confidence, 0);
    for (let y = 92; y < 176; y++) rect(rgb, 180 + Math.floor((y - 92) / 2), y, 10, 1, color);
    const lane = detectLane(rgb, { polarity });
    assert.equal(lane.detectedBands, 3);
    assert.ok(lane.confidence >= 0.8 && lane.confidence <= 1);
    assert.ok(lane.errorX > 0.25 && lane.errorX < 0.4);
    assert.ok(lane.slope > 0);
  }
});

test('calibrated RGB deviation and two-axis gradient energy detect obstacles, not faint seams', () => {
  const rgb = blank(150), floorModel = sampleFloor(rgb);
  rect(rgb, 0, 140, 320, 2, [139, 139, 139]);
  assert.equal(detectFreeSpace(rgb).centerNearBlocked, false);
  rect(rgb, 129, 96, 60, 24, [80, 180, 180]);
  rect(rgb, 220, 135, 50, 24, [90, 90, 90]);
  const view = detectFreeSpace(rgb, { floorModel });
  assert.ok(view.centerMidBlocked && !view.centerNearBlocked);
  assert.equal(view.recommendedDetour, 'left');
  rect(rgb, 15, 135, 50, 24, [90, 90, 90]);
  assert.equal(detectFreeSpace(rgb, { floorModel }).recommendedDetour, 'none');
  for (const vertical of [true, false]) {
    const stripes = blank(150);
    for (let i = 0; i < 24; i += 4) {
      rect(stripes, 140 + (vertical ? i : 0), 132 + (vertical ? 0 : i),
        vertical ? 2 : 40, vertical ? 24 : 2, [128, 128, 128]);
    }
    assert.ok(detectFreeSpace(stripes, { floorModel, edgeThreshold: 16 }).centerNearBlocked);
    assert.ok(!detectFreeSpace(stripes, { floorModel, edgeThreshold: 28 }).centerNearBlocked);
  }
});

test('only the tracked tape is masked; a wider crossing object still blocks', () => {
  const rgb = blank(155);
  rect(rgb, 152, 92, 16, 88, [30, 30, 30]);
  const view = () => detectFreeSpace(rgb, { ignoreLaneMask: detectLane(rgb).mask });
  assert.equal(view().centerNearBlocked, false);
  assert.equal(view().centerMidBlocked, false);
  rect(rgb, 120, 134, 78, 20, [55, 55, 55]);
  assert.equal(view().centerNearBlocked, true);
});

test('320x180 RGB24 CPU perception budget', t => {
  const rgb = blank(175);
  rect(rgb, 164, 92, 14, 88, [60, 60, 60]);
  const process = () => {
    inspectFrameQuality(rgb);
    detectFreeSpace(rgb, { ignoreLaneMask: detectLane(rgb).mask });
  };
  for (let i = 0; i < 10; i++) process();
  const start = performance.now();
  for (let i = 0; i < 100; i++) process();
  const ms = (performance.now() - start) / 100;
  t.diagnostic(`${ms.toFixed(2)} ms/frame`);
  assert.ok(ms < 10);
});
