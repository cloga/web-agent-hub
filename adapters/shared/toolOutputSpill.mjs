import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_FILES = 16;
const MAX_FILES = 64;
const lru = new Map();

function release(entry) {
  try { fs.closeSync(entry.fd); } catch (err) {
    console.warn('[tool-spill] close failed:', err.code);
  }
  if (entry.dir) {
    try { fs.rmdirSync(entry.dir); } catch (err) {
      console.warn('[tool-spill] cleanup failed:', err.code);
    }
  }
}

function discard(id) {
  const entry = lru.get(id);
  lru.delete(id);
  release(entry);
}

// Unlink before writing. Only the open descriptor can access the body; no path
// from a tool call is ever opened and even a process crash releases the data.
function temporaryFile() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hub-output-'));
  const file = path.join(dir, 'body');
  let fd;
  try {
    const { O_CREAT, O_EXCL, O_RDWR, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(file, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0o600);
    fs.unlinkSync(file);
    // Windows may keep a delete-pending directory entry until close.
    if (process.platform === 'win32') return { fd, dir };
    fs.rmdirSync(dir);
    return { fd };
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmdirSync(dir); } catch (cleanupError) {
      console.warn('[tool-spill] cleanup failed:', cleanupError.code);
    }
    throw err;
  }
}

const unavailable = () => ({ ok: false, code: 'SPILL_UNAVAILABLE', error: 'Unknown, expired or out-of-turn spillId.' });
const invalid = (error) => ({ ok: false, code: 'INVALID_SLICE', error });

export function createToolOutputSpill(sessionId) {
  const owner = Symbol();
  let closed = false;
  const owns = (id) => lru.get(id)?.owner === owner;
  function saveRedacted(text) {
    if (closed) return { error: 'turn expired' };
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_BYTES) return { error: 'spill exceeds 4 MiB limit' };
    let entry;
    try {
      const spillId = `spill_${randomBytes(16).toString('hex')}`;
      entry = temporaryFile();
      fs.writeFileSync(entry.fd, text);
      const sessionFiles = [...lru].filter(([, entry]) => entry.sessionId === sessionId);
      if (sessionFiles.length >= MAX_SESSION_FILES) discard(sessionFiles[0][0]);
      if (lru.size >= MAX_FILES) discard(lru.keys().next().value);
      lru.set(spillId, { ...entry, owner, sessionId, bytes });
      let lines = 1;
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lines++;
      return { spillId, bytes, lines, totalChars: text.length };
    } catch (err) {
      if (entry) release(entry);
      console.warn('[tool-spill] write failed:', err.code);
      return { error: 'local spill write failed' };
    }
  }

  function read({ spillId, offsetChars = 0, limitChars = 2000, query = '' } = {}) {
    if (!owns(spillId)) return unavailable();
    if (!Number.isSafeInteger(offsetChars) || offsetChars < 0
      || !Number.isSafeInteger(limitChars) || limitChars < 1 || limitChars > 3000
      || typeof query !== 'string' || query.length > 256 || query.length > limitChars) {
      return invalid('Use a nonnegative offset, limit 1..3000 and an optional literal query up to 256 characters within the limit.');
    }
    const entry = lru.get(spillId);
    let body;
    try {
      const buffer = Buffer.alloc(entry.bytes);
      let pos = 0;
      while (pos < buffer.length) {
        const count = fs.readSync(entry.fd, buffer, pos, buffer.length - pos, pos);
        if (!count) return unavailable();
        pos += count;
      }
      body = buffer.toString('utf8');
    } catch (err) {
      console.warn('[tool-spill] read failed:', err.code);
      return unavailable();
    }
    if (offsetChars > body.length) return invalid('Offset exceeds totalChars.');
    lru.delete(spillId);
    lru.set(spillId, entry);
    let start = offsetChars;
    if (query) {
      const match = body.indexOf(query, offsetChars);
      if (match < 0) return { ok: false, code: 'NO_MATCH', error: 'No literal match at or after offsetChars.' };
      start = Math.max(offsetChars, match - Math.floor((limitChars - query.length) / 2));
    }
    // Leave space for the JSON envelope even under the tightest inline budget.
    let text = body.slice(start, start + limitChars);
    while (JSON.stringify(text).length > 3600) {
      text = text.slice(0, Math.floor(text.length * 0.75));
      if (query && !text.includes(query)) {
        start = body.indexOf(query, start);
        text = body.slice(start, start + query.length);
      }
    }
    return { ok: true, offsetChars: start, text, nextOffsetChars: start + text.length, totalChars: body.length };
  }

  return {
    saveRedacted, read, owns,
    close() {
      closed = true;
      for (const id of lru.keys()) if (owns(id)) discard(id);
    },
  };
}
