import { WIDTH, HEIGHT, fenceClearance } from './visionCalibration.mjs';

function blob() {
  return { count: 0, sumU: 0, sumV: 0, left: WIDTH, right: 0, top: HEIGHT, bottom: 0 };
}

function add(region, u, v) {
  region.count++;
  region.sumU += u;
  region.sumV += v;
  region.left = Math.min(region.left, u);
  region.right = Math.max(region.right, u);
  region.top = Math.min(region.top, v);
  region.bottom = Math.max(region.bottom, v);
}

function center(region, project) {
  return project(region.sumU / region.count, region.sumV / region.count);
}

function markerPose(front, rear, { project, robotRadius }, timestamp) {
  for (const region of [front, rear]) {
    const area = (region.right - region.left + 1) * (region.bottom - region.top + 1);
    if (region.count < 9 || region.count < area * 0.45) return null;
  }
  const [fx, fy] = center(front, project), [rx, ry] = center(rear, project);
  const span = Math.hypot(fx - rx, fy - ry);
  if (span < 0.06 || span > 2 * robotRadius) return null;
  const confidence = Math.min(1, front.count / 20, rear.count / 20,
    2 * Math.min(front.count, rear.count) / Math.max(front.count, rear.count));
  return {
    x: (fx + rx) / 2, y: (fy + ry) / 2, yawRad: Math.atan2(fy - ry, fx - rx),
    confidence, timestamp, source: 'markers',
  };
}

function regions(mask, pose, { project, robotRadius }) {
  if (pose) {
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const [x, y] = project(i % WIDTH, Math.floor(i / WIDTH));
      if (Math.hypot(x - pose.x, y - pose.y) <= robotRadius) mask[i] = 0;
    }
  }
  const result = [], queue = new Int32Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    let tail = 0;
    const region = blob();
    function visit(k) {
      if (mask[k]) {
        mask[k] = 0;
        queue[tail++] = k;
      }
    }
    visit(i);
    for (let head = 0; head < tail; head++) {
      const index = queue[head], u = index % WIDTH, v = Math.floor(index / WIDTH);
      add(region, u, v);
      if (u) visit(index - 1);
      if (u < WIDTH - 1) visit(index + 1);
      visit(index - WIDTH);
      visit(index + WIDTH);
    }
    if (region.count >= 4) result.push(region);
    if (result.length > 256) throw new Error('Unstable background');
  }
  return result;
}

function enclose({ left, right, top, bottom }, project) {
  const [x, y] = project((left + right) / 2, (top + bottom) / 2);
  let radius = 0;
  for (const u of [left - 0.5, right + 0.5]) for (const v of [top - 0.5, bottom + 0.5]) {
    const [a, b] = project(u, v);
    radius = Math.max(radius, Math.hypot(a - x, b - y));
  }
  return { x, y, radius };
}

// Ray to first contact with an inflated obstacle or a fence edge's swept disc.
export function sectorRange({ pose, obstacles }, { safePolygon, robotRadius }, angle, buffer = 0) {
  const dx = Math.cos(angle), dy = Math.sin(angle);
  let range = Infinity;
  function circle(x, y, radius) {
    const rx = x - pose.x, ry = y - pose.y;
    const along = rx * dx + ry * dy, across = rx * dy - ry * dx;
    if (along > 0 && Math.abs(across) < radius) {
      range = Math.min(range, Math.max(0, along - Math.sqrt(radius * radius - across * across)));
    }
  }
  for (const { x, y, radius } of obstacles) circle(x, y, radius + robotRadius + buffer);
  const inset = robotRadius + 0.05;
  for (let i = 0; i < safePolygon.length; i++) {
    const [x, y] = safePolygon[i], [a, b] = safePolygon.at(i - 1);
    circle(x, y, inset);
    const length = Math.hypot(x - a, y - b);
    const ex = (x - a) / length, ey = (y - b) / length;
    const side = (pose.x - a) * ey - (pose.y - b) * ex;
    const rate = dx * ey - dy * ex;
    if (side * rate >= 0) continue;
    const t = (Math.sign(side) * inset - side) / rate;
    const along = (pose.x + t * dx - a) * ex + (pose.y + t * dy - b) * ey;
    if (t >= 0 && along >= 0 && along <= length) range = Math.min(range, t);
  }
  return range;
}

export function trackFrame(calibration, { rgb, timestamp }) {
  if (!(rgb instanceof Uint8Array) || rgb.length !== WIDTH * HEIGHT * 3 || !Number.isFinite(timestamp)) {
    throw new Error('Invalid timed rgb24 frame');
  }
  const { backgroundRgb, project, robotRadius, safePolygon } = calibration;
  const front = blob(), rear = blob(), mask = new Uint8Array(WIDTH * HEIGHT);
  let sum = 0, squares = 0;
  for (let i = 0, k = 0; i < mask.length; i++, k += 3) {
    const r = rgb[k], g = rgb[k + 1], b = rgb[k + 2];
    const light = (77 * r + 150 * g + 29 * b) / 256;
    sum += light;
    squares += light * light;
    if (r > 140 && r > g + 75 && r > b + 75) add(front, i % WIDTH, Math.floor(i / WIDTH));
    if (b > 140 && b > g + 75 && b > r + 75) add(rear, i % WIDTH, Math.floor(i / WIDTH));
    if (backgroundRgb && Math.max(Math.abs(r - backgroundRgb[k]), Math.abs(g - backgroundRgb[k + 1]),
      Math.abs(b - backgroundRgb[k + 2])) > 55) mask[i] = 1;
  }
  const brightness = sum / mask.length, variance = squares / mask.length - brightness ** 2;
  if (brightness < 24 || variance < 16) {
    return { frameQuality: 'black_or_occluded', timestamp, brightness, variance, pose: null };
  }
  let pose = markerPose(front, rear, calibration, timestamp);
  const changes = backgroundRgb ? regions(mask, pose, calibration) : [];
  if (!pose && !front.count && !rear.count && changes.length === 1 && changes[0].count >= 20) {
    // A single silhouette has no observable heading. Never invent a heading for motion.
    const [x, y] = center(changes[0], project);
    pose = { x, y, yawRad: null, confidence: 0.4, timestamp, source: 'foreground' };
  }
  const obstacles = [...calibration.obstacles, ...changes.map(region => enclose(region, project))];
  const observation = { frameQuality: 'ok', timestamp, brightness, variance, pose, obstacles };
  if (pose && Number.isFinite(pose.yawRad)) {
    observation.fence = fenceClearance(safePolygon, pose) - robotRadius;
    observation.clearance = Math.min(...obstacles.map(o => Math.hypot(o.x - pose.x, o.y - pose.y) - o.radius - robotRadius));
    observation.sectors = [-90, -60, -30, 0, 30, 60, 90].map(degrees => ({
      degrees, range: sectorRange(observation, calibration, pose.yawRad + degrees * Math.PI / 180),
    }));
  }
  return observation;
}
