import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { loadCameraSources } from '../src/cameraSourceRegistry.mjs';
import { isPrivateOrLoopbackAddress } from '../src/httpSecurity.mjs';

// Only write to the installer's private staging file. Never source shell input
// or pass stream credentials through command arguments, JSON or stdout.
const [previous, staged] = process.argv.slice(2);
const read = file => parseEnv(readFileSync(file, 'utf8'));
const saved = existsSync(previous) ? read(previous) : {};
const current = read(staged);
const mapping = saved.STACKCHAN_CAMERA_SOURCES_JSON;
loadCameraSources(saved); // Reject invalid existing mappings before replacing the file.
const rows = mapping ? JSON.parse(mapping) : [];
const tokens = new Map([['CAMERA_STREAM_TOKEN', saved.CAMERA_STREAM_TOKEN || '']]);
for (const { tokenEnv } of rows) {
  if (tokenEnv && saved[tokenEnv] && !Object.hasOwn(current, tokenEnv)) tokens.set(tokenEnv, saved[tokenEnv]);
}

if (!mapping || rows.length) {
  const dir = dirname(previous);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /^camera-device(?:-[a-z0-9][a-z0-9_-]{0,31})?\.env$/.test(f.name))
    .map(f => f.name).sort((a, b) => Number(b === 'camera-device.env') - Number(a === 'camera-device.env') || a.localeCompare(b));
  const cameras = files.map(name => ({ name, env: read(join(dir, name)) }));
  const hubTokens = new Set([current, saved, ...cameras.map(c => c.env)].flatMap(env => [env.HUB_HOST_TOKEN, env.HOST_TOKEN]).filter(Boolean));
  for (const { name, env } of cameras) {
    const primary = name === 'camera-device.env';
    if (primary && mapping) continue;
    const deviceId = env.CAMERA_DEVICE_ID || (primary ? `camera-${hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'host'}` : '');
    const address = env.CAMERA_STREAM_HOST || '127.0.0.1';
    const host = address === 'localhost' ? '127.0.0.1' : address;
    const port = env.CAMERA_STREAM_PORT || '18792';
    const streamPort = Number(port);
    const token = env.CAMERA_STREAM_TOKEN;
    const tokenEnv = primary ? 'CAMERA_STREAM_TOKEN'
      : `CAMERA_STREAM_${createHash('sha256').update(deviceId).digest('hex').slice(0, 12).toUpperCase()}_TOKEN`;
    if (rows.some(row => row.deviceId === deviceId)) continue;
    if (rows.length >= 32 || !/^[\w.:-]{1,80}$/.test(deviceId) || ['.', '..'].includes(deviceId)
      || !isIPv4(host) || !isPrivateOrLoopbackAddress(host) || (host.startsWith('127.') && host !== '127.0.0.1')
      || !/^\d+$/.test(port) || streamPort < 1 || streamPort > 65535
      || rows.some(row => (row.host === host && row.streamPort === streamPort) || row.tokenEnv === tokenEnv)
      || !token || /[\s'"\\#]/.test(token) || hubTokens.has(token) || hubTokens.has(deviceId) || deviceId === token
      || (tokens.get(tokenEnv) && tokens.get(tokenEnv) !== token)) {
      console.warn('Skipped invalid or conflicting local camera registration.');
      continue;
    }
    rows.push({ kind: 'camera', deviceId, host, streamPort, tokenEnv });
    tokens.set(tokenEnv, token);
  }
}
const lines = ['', '# Local camera registration (use [] to disable automatic registration)',
  `STACKCHAN_CAMERA_SOURCES_JSON=${mapping || rows.length ? JSON.stringify(rows) : ''}`];
for (const [key, value] of tokens) {
  if (/[\r\n\0]/.test(value)) throw new Error('Invalid camera token setting');
  lines.push(`${key}=${value}`);
}
appendFileSync(staged, `${lines.join('\n')}\n`);
