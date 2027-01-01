import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const WIDTH = 320, HEIGHT = 180;
const defaultPath = join(homedir(), '.web-agent-hub', 'rover-vision-calibration.json');
const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const eps = 1e-9;

function homography(points) {
  if (!Array.isArray(points) || points.length !== 4) throw new Error('Four correspondences required');
  const rows = [];
  for (const { pixel, ground } of points) {
    if (!point(pixel) || !point(ground) || pixel[0] < 0 || pixel[0] >= WIDTH || pixel[1] < 0 || pixel[1] >= HEIGHT) {
      throw new Error('Invalid pixel or ground coordinates');
    }
    const [u, v] = pixel, [x, y] = ground;
    rows.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x], [0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  // Fix h33 = 1. Partial pivoting keeps the eight projective equations independent.
  for (let i = 0; i < 8; i++) {
    let pivot = i;
    for (let k = i + 1; k < 8; k++) if (Math.abs(rows[k][i]) > Math.abs(rows[pivot][i])) pivot = k;
    [rows[i], rows[pivot]] = [rows[pivot], rows[i]];
    const divisor = rows[i][i];
    if (Math.abs(divisor) < eps) throw new Error('Singular calibration');
    for (let j = i; j <= 8; j++) rows[i][j] /= divisor;
    for (let k = 0; k < 8; k++) {
      if (k === i) continue;
      const factor = rows[k][i];
      for (let j = i; j <= 8; j++) rows[k][j] -= rows[i][j] * factor;
    }
  }
  const [a, b, c, d, e, f, g, h] = rows.map(row => row[8]);
  const det = a * (e - f * h) - b * (d - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw new Error('Singular ground transform');
  function project(u, v) {
    const scale = g * u + h * v + 1;
    const x = (a * u + b * v + c) / scale, y = (d * u + e * v + f) / scale;
    if (scale <= eps || !Number.isFinite(x + y)) throw new Error('Projection crosses horizon');
    return [x, y];
  }
  for (const { pixel, ground } of points) {
    const [x, y] = project(...pixel);
    if (Math.hypot(x - ground[0], y - ground[1]) > 1e-6) throw new Error('Reprojection error');
  }
  return project;
}

function cross([x, y], [a, b], [u, v]) {
  return (a - x) * (v - y) - (b - y) * (u - x);
}

function validateFence(polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 64 || !polygon.every(point)) {
    throw new Error('Invalid safePolygon');
  }
  const n = polygon.length;
  for (let i = 0; i < n; i++) {
    const a = polygon[i], b = polygon[(i + 1) % n];
    if (Math.abs(cross(polygon.at(i - 1), a, b)) < eps) throw new Error('Degenerate fence edge');
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = polygon[j], d = polygon[(j + 1) % n];
      if (cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0) {
        throw new Error('Crossing fence edges');
      }
    }
  }
}

export function fenceClearance(polygon, { x, y }) {
  let inside = false, nearest = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const [ax, ay] = polygon.at(i - 1), [bx, by] = polygon[i];
    const dx = bx - ax, dy = by - ay;
    if ((ay > y) !== (by > y) && x < ax + dx * (y - ay) / dy) inside = !inside;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    nearest = Math.min(nearest, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return inside ? nearest : -nearest;
}

export function createCalibration({ points, safePolygon, obstacles, backgroundRgb, robotRadius = 0.15 }) {
  const project = homography(points);
  const image = [project(0, 0), project(WIDTH - 1, 0), project(WIDTH - 1, HEIGHT - 1), project(0, HEIGHT - 1)];
  validateFence(safePolygon);
  if (safePolygon.some(([x, y]) => fenceClearance(image, { x, y }) < -eps)) throw new Error('Fence outside image');
  if (!Number.isFinite(robotRadius) || robotRadius < 0.1 || robotRadius > 0.5) throw new Error('Invalid body radius');
  if (backgroundRgb !== undefined && (!(Array.isArray(backgroundRgb) || backgroundRgb instanceof Uint8Array)
    || backgroundRgb.length !== WIDTH * HEIGHT * 3
    || !backgroundRgb.every(n => Number.isInteger(n) && n >= 0 && n <= 255))) throw new Error('Invalid backgroundRgb');
  if (obstacles === undefined && backgroundRgb) obstacles = [];
  if (!Array.isArray(obstacles) || obstacles.length > 256 || obstacles.some(({ x, y, radius }) =>
    ![x, y, radius].every(Number.isFinite) || radius <= 0)) throw new Error('Provide obstacle circles or a background');
  return {
    points: points.map(({ pixel, ground }) => ({ pixel, ground })), safePolygon, robotRadius,
    obstacles: obstacles.map(({ x, y, radius }) => ({ x, y, radius })),
    backgroundRgb: backgroundRgb && Uint8Array.from(backgroundRgb), project,
  };
}

export async function saveCalibration(config, file = defaultPath) {
  const { project, backgroundRgb, ...data } = createCalibration(config);
  if (backgroundRgb) data.backgroundRgb = [...backgroundRgb];
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, file);
  } catch (error) {
    await unlink(temp);
    throw error;
  }
}

export async function loadCalibration(file = defaultPath) {
  return createCalibration(JSON.parse(await readFile(file, 'utf8')));
}
