import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const HOTSPOT_FILES = Object.freeze([
  'web/app.js',
  'web/styles.css',
  'api/src/functions/sessions.js',
  'api/src/lib/store.js',
  'api/src/functions/superMaster.js',
  'api/src/lib/superMaster.js',
]);

function size(source) {
  const text = source.replace(/\r\n/g, '\n');
  return {
    lines: text ? text.split('\n').length - Number(text.endsWith('\n')) : 0,
    bytes: Buffer.byteLength(text),
  };
}

export function verifyHotspotSize({ repoRoot, base }) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) {
    throw new Error('Hotspot size check requires a resolved Git base commit.');
  }
  const growth = [];
  const hotspots = HOTSPOT_FILES.map((file) => {
    const target = path.join(repoRoot, file);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Hotspot size check requires a regular file: ${file}`);
    }
    const previous = size(execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', `${base}:${file}`], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024,
    }));
    const current = size(fs.readFileSync(target, 'utf8'));
    if (current.lines > previous.lines || current.bytes > previous.bytes) {
      growth.push(`${file}: ${previous.lines} -> ${current.lines} lines, ${previous.bytes} -> ${current.bytes} bytes`);
    }
    return { file, ...current, previous };
  });
  if (growth.length) throw new Error(`Hotspots must not grow relative to ${base}:\n${growth.join('\n')}`);
  return hotspots;
}
