import fs from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  DEFAULT_HISTORY_CHUNK_BYTES,
  DEFAULT_HISTORY_MAX_MESSAGE_CHARS,
  DEFAULT_HISTORY_MAX_SCAN_BYTES,
  DEFAULT_HISTORY_MAX_SCAN_MS,
  DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES,
  DEFAULT_HISTORY_MAX_TOTAL_CHARS,
  applyHistoryEvent,
  boundHistoryMessages,
  createHistoryParserState,
  deserializeHistoryParserState,
  finalizeHistoryMessages,
  hasSafeEarlyStop,
  isVisibleMessageCandidate,
  parseFilteredLineBuffer,
  pruneHistoryParserState,
  pushCoalescedEvent,
  serializeHistoryParserState,
} from './historyParser.mjs';

export const DEFAULT_HISTORY_MAX_DELTA_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HISTORY_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_HISTORY_IDLE_TIMEOUT_MS = 30_000;

export function sanitizeCopilotSessionId(sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw || raw === '.' || raw === '..' || !/^[A-Za-z0-9._-]+$/.test(raw)) return '';
  return raw;
}

function readExactSync(fd, position, length) {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/**
 * Non-overlapping reverse-chunked bounded history scanner.
 * Never escalates to full-file `stat.size` reads; preserves partial results when
 * `maxScanBytes` or `maxScanMs` is reached.
 */
export function readCopilotHistoryTailSync(eventsPath, {
  limit = 40,
  maxMessageChars = DEFAULT_HISTORY_MAX_MESSAGE_CHARS,
  maxTotalChars = DEFAULT_HISTORY_MAX_TOTAL_CHARS,
  chunkBytes = DEFAULT_HISTORY_CHUNK_BYTES,
  maxScanBytes = DEFAULT_HISTORY_MAX_SCAN_BYTES,
  maxScanMs = DEFAULT_HISTORY_MAX_SCAN_MS,
  maxSingleLineBytes = DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES,
} = {}) {
  const safeLimit = Math.max(1, Math.floor(Number(limit) || 40));
  const safeChunk = Math.max(4096, Math.floor(Number(chunkBytes) || DEFAULT_HISTORY_CHUNK_BYTES));
  const safeMaxScan = Math.max(4096, Math.floor(Number(maxScanBytes) || DEFAULT_HISTORY_MAX_SCAN_BYTES));
  const safeMaxMs = Number.isFinite(Number(maxScanMs)) ? Number(maxScanMs) : DEFAULT_HISTORY_MAX_SCAN_MS;
  const safeMaxLine = Math.max(1024, Math.floor(Number(maxSingleLineBytes) || DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES));

  const empty = {
    parserState: createHistoryParserState({ maxMessageChars }),
    trailingEvent: null,
    messages: [],
    parsedOffset: 0,
    fileSize: 0,
    ino: 0,
    mtimeMs: 0,
    reachedStart: true,
    scanBytes: 0,
    hitBudget: false,
    failed: false,
  };

  let fd;
  try { fd = fs.openSync(eventsPath, 'r'); } catch { return { ...empty, failed: true }; }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return { ...empty, ino: fstat.ino, mtimeMs: fstat.mtimeMs, failed: true };
    if (fstat.size <= 0) return { ...empty, ino: fstat.ino, mtimeMs: fstat.mtimeMs };
    const fileSize = fstat.size;
    const minOffset = Math.max(0, fileSize - safeMaxScan);
    let cursor = fileSize;
    let carryChunks = [];
    let carryBytes = 0;
    let carryOverflow = false;
    let completeOffset = -1;
    let trailingEvent = null;
    const chunksEventsReversed = [];
    let candidateVisible = 0;
    let nextEarlyStopAt = safeLimit + 4;
    let scanBytes = 0;
    let hitBudget = false;
    const startedAt = Date.now();

    const assembleCarry = (leftBuf) => {
      if (carryOverflow) return null;
      const total = leftBuf.length + carryBytes;
      if (total <= 0 || total > safeMaxLine) return null;
      if (carryChunks.length === 0) return leftBuf;
      const ordered = carryChunks.slice().reverse();
      return leftBuf.length > 0 ? Buffer.concat([leftBuf, ...ordered], total) : Buffer.concat(ordered, total);
    };
    const countCandidate = (ev) => { if (isVisibleMessageCandidate(ev)) candidateVisible += 1; };

    while (cursor > minOffset) {
      if (scanBytes > 0 && safeMaxMs > 0 && (Date.now() - startedAt) >= safeMaxMs) {
        hitBudget = true;
        break;
      }
      const readStart = Math.max(minOffset, cursor - safeChunk);
      const chunk = readExactSync(fd, readStart, cursor - readStart);
      if (chunk.length === 0) break;
      scanBytes += chunk.length;
      const isFirstChunk = cursor === fileSize;
      cursor = readStart;

      const firstNl = chunk.indexOf(0x0a);
      if (firstNl === -1) {
        if (!carryOverflow) {
          if (carryBytes + chunk.length > safeMaxLine) {
            carryOverflow = true;
            carryChunks = [];
            carryBytes = 0;
          } else {
            carryChunks.push(chunk);
            carryBytes += chunk.length;
          }
        }
        continue;
      }

      const lastNl = chunk.lastIndexOf(0x0a);
      let boundaryEvent = null;
      const rightPart = chunk.subarray(lastNl + 1);
      if (isFirstChunk || completeOffset === -1) {
        completeOffset = readStart + lastNl + 1;
        const tailLine = assembleCarry(rightPart);
        if (tailLine) {
          trailingEvent = parseFilteredLineBuffer(tailLine, 0, tailLine.length, safeMaxLine);
          countCandidate(trailingEvent);
        }
      } else {
        const joined = assembleCarry(rightPart);
        if (joined) {
          boundaryEvent = parseFilteredLineBuffer(joined, 0, joined.length, safeMaxLine);
          countCandidate(boundaryEvent);
        }
      }
      carryChunks = [];
      carryBytes = 0;
      carryOverflow = false;

      const chunkEvents = [];
      if (readStart === 0 && firstNl > 0) {
        const firstEv = parseFilteredLineBuffer(chunk, 0, firstNl, safeMaxLine);
        if (firstEv) { pushCoalescedEvent(chunkEvents, firstEv); countCandidate(firstEv); }
      } else if (readStart > 0 && firstNl > 0) {
        if (firstNl > safeMaxLine) carryOverflow = true;
        else { carryChunks.push(Buffer.from(chunk.subarray(0, firstNl))); carryBytes = firstNl; }
      }

      let pos = firstNl + 1;
      while (pos < lastNl) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl < 0 || nl > lastNl) break;
        if (nl > pos) {
          const ev = parseFilteredLineBuffer(chunk, pos, nl, safeMaxLine);
          if (ev) { pushCoalescedEvent(chunkEvents, ev); countCandidate(ev); }
        }
        pos = nl + 1;
      }
      if (boundaryEvent) pushCoalescedEvent(chunkEvents, boundaryEvent);
      if (chunkEvents.length > 0) chunksEventsReversed.push(chunkEvents);

      if (cursor > minOffset && candidateVisible >= nextEarlyStopAt) {
        nextEarlyStopAt = candidateVisible + 4;
        if (hasSafeEarlyStop(chunksEventsReversed, trailingEvent, { limit: safeLimit, maxMessageChars, maxTotalChars })) {
          break;
        }
      }
    }

    const reachedStart = cursor === 0;
    if (cursor === minOffset && minOffset > 0) hitBudget = true;
    if (reachedStart && !carryOverflow && carryBytes > 0) {
      const firstLine = assembleCarry(Buffer.alloc(0));
      if (firstLine) {
        const ev = parseFilteredLineBuffer(firstLine, 0, firstLine.length, safeMaxLine);
        if (ev) {
          if (completeOffset === -1) { completeOffset = 0; trailingEvent = ev; }
          else chunksEventsReversed.push([ev]);
        }
      }
    }
    if (completeOffset === -1) completeOffset = reachedStart ? 0 : minOffset;

    const parserState = createHistoryParserState({ maxMessageChars });
    for (let i = chunksEventsReversed.length - 1; i >= 0; i -= 1) {
      for (const ev of chunksEventsReversed[i]) applyHistoryEvent(parserState, ev);
    }
    const messages = finalizeHistoryMessages(parserState, { limit: safeLimit, maxTotalChars, trailingEvent });
    return {
      parserState,
      trailingEvent,
      messages,
      parsedOffset: completeOffset,
      fileSize,
      ino: fstat.ino,
      mtimeMs: fstat.mtimeMs,
      reachedStart,
      scanBytes,
      hitBudget,
      failed: false,
    };
  } catch {
    return { ...empty, failed: true };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/**
 * Bounded forward byte-range reader for incremental appends.
 * Reads `[fromOffset, toOffset]` strictly up to the last complete `\n` so
 * partial trailing lines currently being written are never lost or double-parsed.
 */
export function readCopilotHistoryDeltaSync(eventsPath, fromOffset, toOffset, {
  chunkBytes = DEFAULT_HISTORY_CHUNK_BYTES,
  maxSingleLineBytes = DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES,
} = {}) {
  const safeFrom = Math.max(0, Math.floor(Number(fromOffset) || 0));
  const safeChunk = Math.max(4096, Math.floor(Number(chunkBytes) || DEFAULT_HISTORY_CHUNK_BYTES));
  const safeMaxLine = Math.max(1024, Math.floor(Number(maxSingleLineBytes) || DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES));
  const empty = {
    nextOffset: safeFrom,
    readEndOffset: safeFrom,
    events: [],
    truncated: false,
    fileSize: 0,
    ino: 0,
    mtimeMs: 0,
    scanBytes: 0,
    failed: false,
  };

  let fd;
  try { fd = fs.openSync(eventsPath, 'r'); } catch { return { ...empty, failed: true }; }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return { ...empty, ino: fstat.ino, mtimeMs: fstat.mtimeMs, failed: true };
    if (fstat.size < safeFrom) {
      return {
        nextOffset: fstat.size,
        readEndOffset: fstat.size,
        events: [],
        truncated: true,
        fileSize: fstat.size,
        ino: fstat.ino,
        mtimeMs: fstat.mtimeMs,
        scanBytes: 0,
        failed: false,
      };
    }
    const effectiveEnd = Number.isFinite(Number(toOffset))
      ? Math.min(fstat.size, Math.max(safeFrom, Math.floor(Number(toOffset))))
      : fstat.size;
    const events = [];
    let pos = safeFrom;
    let nextOffset = safeFrom;
    let pendingChunks = [];
    let pendingBytes = 0;
    let pendingOverflow = false;
    let scanBytes = 0;

    while (pos < effectiveEnd) {
      const chunk = readExactSync(fd, pos, Math.min(safeChunk, effectiveEnd - pos));
      if (chunk.length === 0) break;
      scanBytes += chunk.length;
      let scanPos = 0;
      while (scanPos < chunk.length) {
        const nl = chunk.indexOf(0x0a, scanPos);
        if (nl < 0) break;
        const piece = chunk.subarray(scanPos, nl);
        if (!pendingOverflow) {
          const total = pendingBytes + piece.length;
          if (total > 0 && total <= safeMaxLine) {
            const lineBuf = pendingChunks.length === 0 ? piece : Buffer.concat([...pendingChunks, piece], total);
            const ev = parseFilteredLineBuffer(lineBuf, 0, lineBuf.length, safeMaxLine);
            if (ev) pushCoalescedEvent(events, ev);
          }
        }
        pendingChunks = [];
        pendingBytes = 0;
        pendingOverflow = false;
        nextOffset = pos + nl + 1;
        scanPos = nl + 1;
      }
      if (scanPos < chunk.length && !pendingOverflow) {
        const remLen = chunk.length - scanPos;
        if (pendingBytes + remLen > safeMaxLine) {
          pendingOverflow = true;
          pendingChunks = [];
          pendingBytes = 0;
        } else {
          pendingChunks.push(Buffer.from(chunk.subarray(scanPos)));
          pendingBytes += remLen;
        }
      }
      pos += chunk.length;
    }
    return {
      nextOffset,
      readEndOffset: pos,
      events,
      truncated: false,
      fileSize: fstat.size,
      ino: fstat.ino,
      mtimeMs: fstat.mtimeMs,
      scanBytes,
      failed: false,
    };
  } catch {
    return { ...empty, failed: true };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function executeWorkerRequest(req) {
  const { op } = req;
  if (op === 'scan') {
    const result = readCopilotHistoryTailSync(req.eventsPath, req.options);
    return {
      serializedState: serializeHistoryParserState(result.parserState),
      trailingEvent: result.trailingEvent,
      messages: result.messages,
      parsedOffset: result.parsedOffset,
      fileSize: result.fileSize,
      ino: result.ino,
      mtimeMs: result.mtimeMs,
      reachedStart: result.reachedStart,
      scanBytes: result.scanBytes,
      hitBudget: result.hitBudget,
      failed: Boolean(result.failed),
    };
  }
  if (op === 'delta') {
    return readCopilotHistoryDeltaSync(req.eventsPath, req.fromOffset, req.toOffset, req.options);
  }
  throw new Error(`Unknown history worker op: ${String(op)}`);
}

if (!isMainThread && workerData?.copilotHistoryWorker === true && parentPort) {
  parentPort.on('message', (req) => {
    if (!req || typeof req !== 'object') return;
    const { id } = req;
    try {
      const result = executeWorkerRequest(req);
      parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * Worker-thread isolated Copilot `events.jsonl` history store with
 * fingerprinted LRU caching, append-only incremental deltas, and single-flight dedup.
 */
export function createCopilotSessionHistoryStore({
  sessionStateRoot,
  maxEntries = 32,
  maxScanBytes = DEFAULT_HISTORY_MAX_SCAN_BYTES,
  chunkBytes = DEFAULT_HISTORY_CHUNK_BYTES,
  maxScanMs = DEFAULT_HISTORY_MAX_SCAN_MS,
  maxSingleLineBytes = DEFAULT_HISTORY_MAX_SINGLE_LINE_BYTES,
  maxDeltaBytes = DEFAULT_HISTORY_MAX_DELTA_BYTES,
  maxMessageChars = DEFAULT_HISTORY_MAX_MESSAGE_CHARS,
  maxTotalChars = DEFAULT_HISTORY_MAX_TOTAL_CHARS,
  requestTimeoutMs = DEFAULT_HISTORY_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_HISTORY_IDLE_TIMEOUT_MS,
  useWorker = true,
  WorkerImpl = Worker,
  logger = console,
} = {}) {
  const safeMaxEntries = Math.max(1, Math.floor(Number(maxEntries) || 32));
  const safeMaxDelta = Math.max(4096, Math.floor(Number(maxDeltaBytes) || DEFAULT_HISTORY_MAX_DELTA_BYTES));
  const safeRequestTimeout = Math.max(50, Math.floor(Number(requestTimeoutMs) || DEFAULT_HISTORY_REQUEST_TIMEOUT_MS));
  const safeIdleTimeout = Number.isFinite(Number(idleTimeoutMs))
    ? Math.max(0, Math.floor(Number(idleTimeoutMs)))
    : DEFAULT_HISTORY_IDLE_TIMEOUT_MS;

  const cache = new Map();
  const inFlight = new Map();
  const pending = new Map();
  let worker = null;
  let nextReqId = 1;
  let idleTimer = null;
  let disposed = false;

  const stats = {
    cacheHits: 0,
    deltaHits: 0,
    fullScans: 0,
    watchDeltas: 0,
    workerSpawns: 0,
    workerTerminations: 0,
    workerErrors: 0,
  };

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const terminateWorker = (reason) => {
    clearIdleTimer();
    const active = worker;
    worker = null;
    if (pending.size > 0) {
      const err = new Error(`Copilot history worker stopped: ${reason}`);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    }
    if (active) {
      stats.workerTerminations += 1;
      active.removeAllListeners();
      active.on('error', () => {});
      return active.terminate().catch(() => {});
    }
    return Promise.resolve();
  };

  const scheduleIdleTimer = () => {
    clearIdleTimer();
    if (!worker || pending.size > 0 || safeIdleTimeout <= 0 || disposed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0 && worker) terminateWorker('idle timeout');
    }, safeIdleTimeout);
    idleTimer.unref?.();
  };

  const ensureWorker = () => {
    if (disposed) throw new Error('History store has been disposed');
    if (worker) return worker;
    const w = new WorkerImpl(new URL('./historyReader.mjs', import.meta.url), {
      execArgv: [],
      workerData: { copilotHistoryWorker: true },
    });
    stats.workerSpawns += 1;
    worker = w;

    w.on('message', (msg) => {
      if (worker !== w || !msg || typeof msg !== 'object') return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (pending.size === 0) scheduleIdleTimer();
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'Copilot history worker failed'));
    });

    w.on('error', (err) => {
      if (worker !== w) return;
      stats.workerErrors += 1;
      terminateWorker(err?.message || 'worker error');
    });

    w.on('exit', (code) => {
      if (worker !== w) return;
      if (code !== 0) stats.workerErrors += 1;
      terminateWorker(`worker exited (${code})`);
    });

    // Unref after attaching listeners because `on('message')` implicitly refs the worker port.
    w.unref?.();
    return w;
  };

  const runOp = (req) => {
    if (disposed) return Promise.reject(new Error('History store has been disposed'));
    if (!useWorker) {
      return Promise.resolve().then(() => executeWorkerRequest(req));
    }
    clearIdleTimer();
    let w;
    try {
      w = ensureWorker();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = nextReqId;
    nextReqId += 1;
    return new Promise((resolve, reject) => {
      // Keep the bounded request timeout ref'd while an op is actively awaited;
      // every completion/error/timeout/dispose path clears it, while the idle worker stays unref'd.
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        stats.workerErrors += 1;
        terminateWorker('request timeout');
      }, safeRequestTimeout);
      pending.set(id, { resolve, reject, timer });
      try {
        w.postMessage({ ...req, id });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
        if (pending.size === 0) scheduleIdleTimer();
      }
    });
  };

  const touchCache = (key, entry) => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > safeMaxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const resolveEventsPath = (sessionId) => {
    const safeSid = sanitizeCopilotSessionId(sessionId);
    if (!safeSid || !sessionStateRoot) return null;
    return {
      safeSid,
      cacheKey: `${sessionStateRoot}\0${safeSid}`,
      eventsPath: path.join(sessionStateRoot, safeSid, 'events.jsonl'),
    };
  };

  const readHistoryWithStatus = async (sessionId, opts = {}) => {
    if (disposed) return { messages: [], failed: true };
    const resolved = resolveEventsPath(sessionId);
    if (!resolved) return { messages: [], failed: false };
    const { cacheKey, eventsPath } = resolved;
    const effectiveLimit = Math.max(1, Math.floor(Number(opts.limit) || 60));
    const effectiveMaxMessageChars = Math.max(1, Math.floor(Number(opts.maxMessageChars) || maxMessageChars));
    const effectiveMaxTotalChars = Math.max(1, Math.floor(Number(opts.maxTotalChars) || maxTotalChars));
    const effectiveMaxScanBytes = opts.maxScanBytes !== undefined ? opts.maxScanBytes : maxScanBytes;
    const effectiveChunkBytes = opts.chunkBytes !== undefined ? opts.chunkBytes : chunkBytes;
    const effectiveMaxScanMs = opts.maxScanMs !== undefined ? opts.maxScanMs : maxScanMs;

    // Single-flight dedup synchronously BEFORE awaiting fs.promises.stat so concurrent
    // callers with different limits cannot reorder in the libuv threadpool.
    const activeFlight = inFlight.get(cacheKey);
    if (activeFlight) {
      if (activeFlight.maxMessageChars === effectiveMaxMessageChars && activeFlight.limit >= effectiveLimit) {
        const shared = await activeFlight.promise;
        return { messages: boundHistoryMessages(shared.messages, effectiveLimit, effectiveMaxTotalChars), failed: Boolean(shared.failed) };
      }
      await activeFlight.promise.catch(() => {});
      if (disposed) return { messages: [], failed: true };
      return readHistoryWithStatus(sessionId, opts);
    }

    const run = async () => {
      const cached = cache.get(cacheKey);
      let st;
      try {
        st = await fs.promises.stat(eventsPath);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          cache.delete(cacheKey);
          return { messages: [], failed: false };
        }
        return { messages: cached ? cached.messages : [], failed: true };
      }
      if (!st.isFile()) return { messages: [], failed: true };
      if (st.size <= 0) {
        cache.delete(cacheKey);
        return { messages: [], failed: false };
      }

      const hasEnoughCached = cached
        && (cached.limit >= effectiveLimit
          || (cached.reachedStart && cached.messages.length < cached.limit));
      if (cached
        && cached.ino === st.ino
        && cached.size === st.size
        && cached.mtimeMs === st.mtimeMs
        && cached.maxMessageChars === effectiveMaxMessageChars
        && hasEnoughCached) {
        stats.cacheHits += 1;
        touchCache(cacheKey, cached);
        return { messages: cached.messages, failed: false };
      }

      const canDelta = Boolean(
        cached
        && cached.ino === st.ino
        && cached.maxMessageChars === effectiveMaxMessageChars
        && hasEnoughCached
        && st.size > cached.size
        && st.size > cached.parsedOffset
        && (st.size - cached.parsedOffset) <= safeMaxDelta,
      );

      if (canDelta) {
        try {
          const delta = await runOp({
            op: 'delta',
            eventsPath,
            fromOffset: cached.parsedOffset,
            toOffset: cached.parsedOffset + safeMaxDelta,
            options: { chunkBytes: effectiveChunkBytes, maxSingleLineBytes },
          });
          if (!delta.failed && !delta.truncated && delta.ino === cached.ino) {
            stats.deltaHits += 1;
            for (const ev of delta.events) applyHistoryEvent(cached.parserState, ev);
            const cacheLimit = Math.max(cached.limit, effectiveLimit);
            pruneHistoryParserState(cached.parserState, Math.max(cacheLimit * 2, 160));
            const readEnd = Number.isFinite(delta.readEndOffset) ? delta.readEndOffset : delta.nextOffset;
            const caughtUp = readEnd >= delta.fileSize;
            cached.parsedOffset = delta.nextOffset;
            cached.size = caughtUp ? delta.fileSize : readEnd;
            cached.mtimeMs = caughtUp ? delta.mtimeMs : 0;
            cached.limit = cacheLimit;
            cached.messages = finalizeHistoryMessages(cached.parserState, {
              limit: cacheLimit,
              maxTotalChars: Math.max(effectiveMaxTotalChars, maxTotalChars),
            });
            touchCache(cacheKey, cached);
            return { messages: cached.messages, failed: false };
          }
        } catch (err) {
          logger?.warn?.('[copilot-worker] history delta read failed, falling back to bounded scan:', err?.message || String(err));
        }
      }

      const fileReset = Boolean(cached && (cached.ino !== st.ino || st.size < cached.size));
      if (fileReset) cache.delete(cacheKey);
      const preservedCached = fileReset ? null : cached;

      try {
        stats.fullScans += 1;
        const res = await runOp({
          op: 'scan',
          eventsPath,
          options: {
            limit: effectiveLimit,
            maxMessageChars: effectiveMaxMessageChars,
            maxTotalChars: Math.max(effectiveMaxTotalChars, maxTotalChars),
            chunkBytes: effectiveChunkBytes,
            maxScanBytes: effectiveMaxScanBytes,
            maxScanMs: effectiveMaxScanMs,
            maxSingleLineBytes,
          },
        });
        if (res.failed) return { messages: preservedCached ? preservedCached.messages : [], failed: true };
        const entry = {
          ino: res.ino,
          size: res.fileSize,
          mtimeMs: res.mtimeMs,
          parsedOffset: res.parsedOffset,
          parserState: deserializeHistoryParserState(res.serializedState),
          messages: res.messages,
          limit: effectiveLimit,
          maxMessageChars: effectiveMaxMessageChars,
          reachedStart: Boolean(res.reachedStart),
        };
        touchCache(cacheKey, entry);
        return { messages: entry.messages, failed: false };
      } catch (err) {
        logger?.warn?.('[copilot-worker] history scan failed:', err?.message || String(err));
        return { messages: preservedCached ? preservedCached.messages : [], failed: true };
      }
    };

    const promise = run();
    inFlight.set(cacheKey, { promise, limit: effectiveLimit, maxMessageChars: effectiveMaxMessageChars });
    try {
      const outcome = await promise;
      return { messages: boundHistoryMessages(outcome.messages, effectiveLimit, effectiveMaxTotalChars), failed: Boolean(outcome.failed) };
    } finally {
      if (inFlight.get(cacheKey)?.promise === promise) inFlight.delete(cacheKey);
    }
  };

  const readHistory = async (sessionId, opts = {}) => (await readHistoryWithStatus(sessionId, opts)).messages;

  const readDelta = async (sessionId, {
    fromOffset = 0,
    limit = 60,
    maxMessageChars: deltaMaxMsgChars = maxMessageChars,
    maxTotalChars: deltaMaxTotalChars = maxTotalChars,
    parserState: externalState = null,
  } = {}) => {
    const safeFrom = Math.max(0, Math.floor(Number(fromOffset) || 0));
    const failResult = (stObj = null) => ({
      size: stObj ? stObj.size : 0,
      readEndOffset: safeFrom,
      ino: stObj ? stObj.ino : 0,
      mtimeMs: stObj ? stObj.mtimeMs : 0,
      nextOffset: safeFrom,
      messages: [],
      resetRequired: false,
      truncated: false,
      overflow: false,
      failed: true,
    });
    if (disposed) return failResult();
    const resolved = resolveEventsPath(sessionId);
    if (!resolved) return failResult();
    const { eventsPath } = resolved;

    let st;
    try { st = await fs.promises.stat(eventsPath); } catch { return failResult(); }
    if (!st.isFile()) return failResult(st);
    if (st.size < safeFrom) {
      return { size: st.size, readEndOffset: st.size, ino: st.ino, mtimeMs: st.mtimeMs, nextOffset: st.size, messages: [], resetRequired: true, truncated: true, overflow: false, failed: false };
    }
    if (st.size === safeFrom) {
      return { size: st.size, readEndOffset: safeFrom, ino: st.ino, mtimeMs: st.mtimeMs, nextOffset: safeFrom, messages: [], resetRequired: false, truncated: false, overflow: false, failed: false };
    }
    if ((st.size - safeFrom) > safeMaxDelta) {
      return { size: st.size, readEndOffset: safeFrom, ino: st.ino, mtimeMs: st.mtimeMs, nextOffset: safeFrom, messages: [], resetRequired: true, truncated: false, overflow: true, failed: false };
    }

    try {
      stats.watchDeltas += 1;
      const inlineSmallDelta = useWorker && WorkerImpl === Worker && !worker && (st.size - safeFrom) <= 65536;
      const res = inlineSmallDelta
        ? readCopilotHistoryDeltaSync(eventsPath, safeFrom, safeFrom + 65536, { chunkBytes, maxSingleLineBytes })
        : await runOp({
          op: 'delta',
          eventsPath,
          fromOffset: safeFrom,
          toOffset: safeFrom + safeMaxDelta,
          options: { chunkBytes, maxSingleLineBytes },
        });
      if (res.failed) return failResult(st);
      if (res.truncated || (st.ino && res.ino && res.ino !== st.ino)) {
        return { size: res.fileSize, readEndOffset: res.fileSize, ino: res.ino, mtimeMs: res.mtimeMs, nextOffset: res.fileSize, messages: [], resetRequired: true, truncated: true, overflow: false, failed: false };
      }
      const state = externalState || createHistoryParserState({ maxMessageChars: deltaMaxMsgChars });
      for (const ev of res.events) applyHistoryEvent(state, ev);
      if (externalState) pruneHistoryParserState(state, Math.max(limit * 2, 160));
      const messages = finalizeHistoryMessages(state, { limit, maxTotalChars: deltaMaxTotalChars });
      const readEnd = Number.isFinite(res.readEndOffset) ? res.readEndOffset : res.nextOffset;
      return { size: res.fileSize, readEndOffset: readEnd, ino: res.ino, mtimeMs: res.mtimeMs, nextOffset: res.nextOffset, messages, resetRequired: false, truncated: false, overflow: false, failed: false };
    } catch (err) {
      logger?.warn?.('[copilot-worker] history watch delta failed:', err?.message || String(err));
      return failResult(st);
    }
  };

  const getJournalBytes = async (sessionId) => {
    const resolved = !disposed && resolveEventsPath(sessionId);
    if (!resolved) return null;
    try { const st = await fs.promises.stat(resolved.eventsPath); return st.isFile() && st.size >= 0 ? Math.floor(st.size) : null; } catch { return null; }
  };
  const getCacheEntryMeta = (sessionId) => {
    const resolved = resolveEventsPath(sessionId);
    const entry = resolved ? cache.get(resolved.cacheKey) : null;
    if (!entry) return null;
    return {
      ino: entry.ino,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      parsedOffset: entry.parsedOffset,
      limit: entry.limit,
      reachedStart: entry.reachedStart,
      messageCount: entry.messages.length,
    };
  };

  const dispose = () => {
    disposed = true;
    cache.clear();
    inFlight.clear();
    return terminateWorker('disposed');
  };

  return { readHistory, readHistoryWithStatus, readDelta, getJournalBytes, getCacheEntryMeta, getStats: () => ({ ...stats, cacheSize: cache.size, workerActive: Boolean(worker) }), dispose };
}
