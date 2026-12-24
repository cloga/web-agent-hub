import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { http1Fetch } from './http1Fetch.mjs';
import {
  isInlineImageAttachment,
  summarizeInlineAttachments,
  decodeInlineImageAttachments as decodeInlineImageAttachmentsRaw,
  materializeInlineImageAttachment,
} from './relay-inline-images.mjs';

export { isInlineImageAttachment, summarizeInlineAttachments };

export function decodeInlineImageAttachments(attachments, { logger = console } = {}) {
  return decodeInlineImageAttachmentsRaw(attachments, { sanitizeRelativePath, logger });
}

const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MB zip-bomb ceiling
const MAX_AUTO_DELIVERABLES = 10;
const MAX_DELIVERABLE_BYTES = 100 * 1024 * 1024; // 100 MB (matches Blob SAS cap)

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  '.hub-uploads',
  '.hub-attachments',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
]);

const SENSITIVE_NAME_RE = /(secret|token|password|passwd|credential|apikey|api_key|private|id_rsa|id_ed25519|\.env|\.pem$|\.key$|\.pfx$|\.p12$)/i;

// Allowlist for deliverable upload / on-demand file.fetch back to Web UI.
// Sensitive filenames (.env, *secret*, *token*, *key*, etc.) remain strictly blocked by SENSITIVE_NAME_RE.
export const DELIVERABLE_EXT_TO_MIME = Object.freeze({
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  doc: 'application/msword',
  ppt: 'application/vnd.ms-powerpoint',
  xls: 'application/vnd.ms-excel',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  toml: 'application/toml',
  ini: 'text/plain',
  conf: 'text/plain',
  json: 'application/json',
  xml: 'application/xml',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  sh: 'text/x-sh',
  ps1: 'text/x-powershell',
  bat: 'text/plain',
  sql: 'application/sql',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  cpp: 'text/plain',
  h: 'text/plain',
  hpp: 'text/plain',
  cs: 'text/plain',
  rb: 'text/plain',
  php: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
  zip: 'application/zip',
});

// Automatic post-turn workspace scan skips code/config extensions to avoid spamming edited
// source files or config.json; explicit file.fetch and markdown links still support all of DELIVERABLE_EXT_TO_MIME.
const AUTO_SCAN_EXCLUDED_EXTS = new Set([
  'json', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'xml',
  'toml', 'ini', 'conf', 'py', 'sh', 'ps1', 'bat', 'sql',
  'go', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'diff', 'patch',
]);

// Inside a Git repository, tracked text/doc/markup files (e.g. docs/*.md, README.md, web/index.html,
// workflow *.yml) are repository source/docs rather than chat deliverables unless explicitly linked
// in the assistant's reply or newly created as untracked outputs.
const GIT_TRACKED_AUTO_SCAN_EXCLUDED_EXTS = new Set([
  'md', 'txt', 'log', 'html', 'htm', 'yaml', 'yml',
]);

export function sanitizeRelativePath(rawPath, fallbackName = 'attachment') {
  const candidate = String(rawPath || fallbackName || 'attachment')
    .replace(/\\/g, '/')
    .replace(/\0/g, '')
    .trim();
  const parts = candidate
    .split('/')
    .map((segment) => segment.replace(/[<>:"|?*]/g, '_').trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..');
  if (parts.length === 0) return 'attachment';
  return parts.join('/');
}

function assertInside(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedRoot
    && !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Path escapes target directory: ${targetPath}`);
  }
  return resolvedTarget;
}

export function allocateUniqueRelativePath(safeRel, uploadRoot, usedLowerSet) {
  const { dir, name, ext } = path.posix.parse(safeRel);
  const existsIgnoringCase = (relativePath) => {
    let current = uploadRoot;
    for (const segment of relativePath.split('/')) {
      if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) return false;
      const match = fs.readdirSync(current).find((entry) => entry.toLowerCase() === segment.toLowerCase());
      if (match === undefined) return false;
      current = path.join(current, match);
    }
    return true;
  };
  let candidate = safeRel;
  for (let suffix = 2; ; suffix += 1) {
    const localPath = assertInside(uploadRoot, path.join(uploadRoot, candidate));
    if (!usedLowerSet.has(candidate.toLowerCase()) && !fs.existsSync(localPath) && !existsIgnoringCase(candidate)) {
      usedLowerSet.add(candidate.toLowerCase());
      return candidate;
    }
    candidate = path.posix.join(dir, `${name}-${suffix}${ext}`);
  }
}

/**
 * Pure-Node ZIP extractor supporting Store (0) and Deflate (8) with Zip-Slip and zip-bomb guards.
 */
export function extractZipSafely(zipBuffer, destDir, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
} = {}) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP archive.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const searchStart = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= searchStart; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP End-of-Central-Directory record not found.');
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry count (${maxEntries}).`);
  }
  if (cdOffset + cdSize > zipBuffer.length) {
    throw new Error('Corrupt ZIP central directory bounds.');
  }

  fs.mkdirSync(destDir, { recursive: true });
  const extractedFiles = [];
  let totalBytes = 0;
  let cursor = cdOffset;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory entry.');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const isDir = rawName.endsWith('/');
    const normalized = rawName.replace(/\\/g, '/');
    if (
      normalized.startsWith('/')
      || normalized.includes('\0')
      || normalized.split('/').some((seg) => seg === '..' || seg.includes(':'))
    ) {
      throw new Error(`Unsafe ZIP entry path rejected: ${rawName}`);
    }
    if (isDir) continue;

    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${rawName}`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Truncated ZIP entry data for ${rawName}`);
    }

    totalBytes += uncompressedSize;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum uncompressed size (${Math.round(maxTotalBytes / (1024 * 1024))} MB).`);
    }

    const compressed = zipBuffer.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = compressed;
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressed, { maxOutputLength: maxTotalBytes });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`);
    }

    if (content.length > maxTotalBytes) {
      throw new Error('ZIP entry exceeds uncompressed size ceiling.');
    }

    const safeRel = sanitizeRelativePath(normalized);
    const outPath = assertInside(destDir, path.join(destDir, safeRel));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content);
    extractedFiles.push(outPath);
  }

  return extractedFiles;
}

async function downloadAttachmentBuffer(url, authHeaders, fetchImpl) {
  const reqUrl = url.includes('?') ? `${url}&redirect=1` : `${url}?redirect=1`;
  let res = await fetchImpl(reqUrl, {
    method: 'GET',
    headers: authHeaders,
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('location')
      : res.headers && (res.headers.location || res.headers.Location);
    if (!location) {
      throw new Error(`Redirect (${res.status}) missing Location header.`);
    }
    // Follow signed Blob SAS URL without leaking hub host auth headers
    res = await fetchImpl(location, { method: 'GET' });
  }

  if (!res.ok) {
    throw new Error(`Download failed (HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function materializeAttachments({
  attachments,
  hubUrl,
  authHeaders,
  workspaceDir,
  turnId,
  fetchImpl = http1Fetch,
  logger = console,
  inlineOnly = false,
}) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }

  const safeTurn = String(turnId || `turn_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  const uploadRoot = path.resolve(workspaceDir, '.hub-uploads', safeTurn);
  fs.mkdirSync(uploadRoot, { recursive: true });

  const results = [];
  const usedLowerSet = new Set();
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    if (isInlineImageAttachment(att)) {
      results.push(materializeInlineImageAttachment(att, {
        uploadRoot, usedLowerSet, sanitizeRelativePath, allocateUniqueRelativePath, assertInside, logger,
      }));
      continue;
    }
    if (inlineOnly || !att.url) continue;
    const filename = String(att.filename || att.attachmentId || 'attachment');
    const safeRel = sanitizeRelativePath(att.relativePath || filename, filename);
    const fullUrl = /^https?:\/\//i.test(att.url)
      ? att.url
      : `${String(hubUrl || '').replace(/\/+$/, '')}${att.url.startsWith('/') ? '' : '/'}${att.url}`;

    try {
      const buffer = await downloadAttachmentBuffer(fullUrl, authHeaders, fetchImpl);
      const relativePath = allocateUniqueRelativePath(safeRel, uploadRoot, usedLowerSet);
      const localPath = assertInside(uploadRoot, path.join(uploadRoot, relativePath));
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, buffer, { flag: 'wx' });

      const mime = att.mime || 'application/octet-stream';
      const entry = {
        filename,
        relativePath,
        localPath,
        size: buffer.length,
        mime,
        ...(mime.startsWith('image/') && buffer.length <= 10 * 1024 * 1024 ? { data: new Uint8Array(buffer) } : {}),
      };

      const isZip = /\.zip$/i.test(filename) || /zip/i.test(String(att.mime || ''));
      if (isZip) {
        const stem = path.posix.basename(relativePath, path.posix.extname(relativePath)) || 'archive';
        try {
          const extractRel = allocateUniqueRelativePath(`${stem}_extracted`, uploadRoot, usedLowerSet);
          const extractDir = assertInside(uploadRoot, path.join(uploadRoot, extractRel));
          const extracted = extractZipSafely(buffer, extractDir);
          entry.extractedDir = extractDir;
          entry.extractedCount = extracted.length;
        } catch (zipErr) {
          logger.warn?.(`[web-agent-hub] failed to extract ZIP ${filename}:`, zipErr && zipErr.message ? zipErr.message : zipErr);
          entry.extractError = zipErr && zipErr.message ? zipErr.message : String(zipErr);
        }
      }

      results.push(entry);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      logger.warn?.(`[web-agent-hub] failed to download attachment ${filename}:`, msg);
      results.push({
        filename,
        relativePath: safeRel,
        error: msg,
      });
    }
  }

  return results;
}

export function formatAttachmentPromptPrefix(materialized) {
  if (!Array.isArray(materialized) || materialized.length === 0) return '';
  const visible = materialized.filter((item) => item && (item.error || item.localPath));
  if (visible.length === 0) return '';
  const lines = ['[用户通过网页上传的附件已下载到本地工作目录，请直接用文件工具读取处理]'];
  for (const item of visible) {
    if (item.error) {
      lines.push(`- ${item.relativePath || item.filename}（下载失败：${item.error}）`);
    } else if (item.extractedDir) {
      lines.push(`- ${item.relativePath || item.filename} → 已保存到 ${item.localPath}，并自动解压到目录 ${item.extractedDir}（共 ${item.extractedCount || 0} 个文件）`);
    } else {
      lines.push(`- ${item.relativePath || item.filename} → ${item.localPath}`);
    }
  }
  return `${lines.join('\n')}\n\n`;
}

function getDeliverableMime(filename, { forAutoScan = false } = {}) {
  const match = String(filename || '').toLowerCase().match(/\.([a-z0-9]{1,10})$/);
  if (!match) return null;
  const ext = match[1];
  if (forAutoScan && AUTO_SCAN_EXCLUDED_EXTS.has(ext)) return null;
  return DELIVERABLE_EXT_TO_MIME[ext] || null;
}

function scanDeliverableCandidates(workspaceDir, { maxDepth = 4, maxEntries = 2000 } = {}) {
  const out = new Map();
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return out;

  let realRoot;
  try {
    realRoot = fs.realpathSync(workspaceDir);
  } catch {
    return out;
  }

  let visited = 0;
  function walk(currentDir, relPrefix, depth) {
    if (depth > maxDepth || visited >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      const name = entry.name;
      // Skip hidden files/folders (.env, .git, .hub-uploads, etc.) and symlinks
      if (!name || name.startsWith('.') || entry.isSymbolicLink()) continue;
      if (IGNORED_SCAN_DIRS.has(name)) continue;

      const fullPath = path.join(currentDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;

      if (entry.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;

      const mime = getDeliverableMime(name, { forAutoScan: true });
      if (!mime) continue;
      if (SENSITIVE_NAME_RE.test(relPath)) continue;

      try {
        const realFile = fs.realpathSync(fullPath);
        if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
          continue;
        }
        const stat = fs.statSync(realFile);
        out.set(relPath, {
          filename: name,
          relativePath: relPath,
          localPath: realFile,
          mime,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs,
        });
      } catch {
        // ignore unreadable/ephemeral files
      }
    }
  }

  walk(realRoot, '', 0);
  return out;
}

function hasGitMarker(dirPath) {
  let current = dirPath;
  while (current) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function inspectGitTrackedState(realRoot, { execFileSyncImpl = execFileSync, timeoutMs = 2000 } = {}) {
  if (!hasGitMarker(realRoot)) return null;
  const gitOpts = {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  };
  try {
    const lsOut = String(execFileSyncImpl('git', ['-C', realRoot, 'ls-files', '-z'], gitOpts) || '');
    const tracked = new Set();
    for (const raw of lsOut.split('\0')) {
      if (!raw) continue;
      tracked.add(raw.replace(/\\/g, '/'));
    }

    // Keep both paths in Git's namespace: absolute Windows paths may use different 8.3 aliases.
    const workspacePrefix = String(
      execFileSyncImpl('git', ['-C', realRoot, 'rev-parse', '--show-prefix'], gitOpts) || '',
    ).replace(/\r?\n$/, '');

    const statusOut = String(
      execFileSyncImpl('git', ['-C', realRoot, 'status', '--porcelain', '-z', '--untracked-files=no'], gitOpts) || '',
    );
    const dirtyTracked = new Set();
    const tokens = statusOut.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const entryPath = entry.slice(3);
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        i += 1; // skip paired original path in -z porcelain output
      }
      if (!entryPath) continue;
      const rel = path.relative(workspacePrefix, entryPath).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        dirtyTracked.add(rel);
      }
    }

    return { gitAvailable: true, tracked, dirtyTracked };
  } catch {
    return { gitAvailable: false, tracked: null, dirtyTracked: null };
  }
}

export function snapshotWorkspaceDeliverables(workspaceDir, options = {}) {
  return scanDeliverableCandidates(workspaceDir, options);
}

export function collectNewDeliverables(workspaceDir, beforeSnapshot, {
  maxFiles = MAX_AUTO_DELIVERABLES,
  maxBytes = MAX_DELIVERABLE_BYTES,
  execFileSyncImpl = execFileSync,
  changedSince = null,
} = {}) {
  const after = scanDeliverableCandidates(workspaceDir);
  // Linux inode timestamps may lag Date.now() by a coarse kernel tick.
  const earliestChangeMs = changedSince === null ? null : changedSince - 10;
  const changed = [];
  for (const [relPath, info] of after.entries()) {
    if (info.size <= 0 || info.size > maxBytes) continue;
    const prev = beforeSnapshot && beforeSnapshot.get(relPath);
    if (earliestChangeMs !== null
      ? info.mtimeMs >= earliestChangeMs || info.birthtimeMs >= earliestChangeMs
      : !prev || info.mtimeMs > prev.mtimeMs + 1 || info.size !== prev.size) {
      changed.push(info);
    }
  }
  if (changed.length === 0) return [];

  let filtered = changed;
  let realRoot = '';
  try {
    realRoot = workspaceDir ? fs.realpathSync(workspaceDir) : '';
  } catch {
    realRoot = '';
  }
  const gitState = realRoot ? inspectGitTrackedState(realRoot, { execFileSyncImpl }) : null;
  if (gitState) {
    filtered = changed.filter((info) => {
      const extMatch = String(info.filename || '').toLowerCase().match(/\.([a-z0-9]{1,10})$/);
      const ext = extMatch ? extMatch[1] : '';
      if (gitState.gitAvailable) {
        if (!gitState.tracked.has(info.relativePath)) return true;
        // Clean git-tracked files only changed due to git pull/checkout/merge/commit.
        if (!gitState.dirtyTracked.has(info.relativePath)) return false;
        // Tracked text/doc/markup files edited in a repo are source edits, not chat deliverables.
        if (GIT_TRACKED_AUTO_SCAN_EXCLUDED_EXTS.has(ext)) return false;
        return true;
      }
      // Fallback when .git marker exists but git binary is unavailable: avoid re-attaching
      // pre-existing text/doc/markup files whose mtime changed during the turn.
      const preExisting = earliestChangeMs !== null
        ? info.birthtimeMs < earliestChangeMs : beforeSnapshot?.has(info.relativePath);
      if (preExisting && GIT_TRACKED_AUTO_SCAN_EXCLUDED_EXTS.has(ext)) {
        return false;
      }
      return true;
    });
  }

  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return filtered.slice(0, maxFiles);
}

export function resolveAuthorizedLocalFile(rawPath, allowedRoots = [], {
  maxBytes = MAX_DELIVERABLE_BYTES,
} = {}) {
  const input = String(rawPath || '').trim().replace(/^<|>$/g, '').trim();
  if (!input || input.includes('\0')) {
    throw new Error('无效的文件路径。');
  }
  const normalizedRoots = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots])
    .filter((r) => typeof r === 'string' && r.trim())
    .map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return path.resolve(r);
      }
    });
  if (normalizedRoots.length === 0) {
    throw new Error('当前节点未配置可访问的工作目录。');
  }

  // Try exact path first; if the model inserted spaces around parentheses (common in CJK filenames),
  // fall back to a normalized filename match inside the same directory.
  let candidate = path.isAbsolute(input)
    ? input
    : path.resolve(normalizedRoots[0], input);

  if (!fs.existsSync(candidate)) {
    const dir = path.dirname(candidate);
    const base = path.basename(candidate);
    const normalizeName = (s) => String(s || '')
      .replace(/[（(]/g, '(')
      .replace(/[）)]/g, ')')
      .replace(/[：:]/g, ':')
      .replace(/\s+/g, '')
      .toLowerCase();
    if (fs.existsSync(dir)) {
      try {
        const targetNorm = normalizeName(base);
        const match = fs.readdirSync(dir).find((name) => normalizeName(name) === targetNorm);
        if (match) {
          candidate = path.join(dir, match);
        }
      } catch {}
    }
  }

  if (!fs.existsSync(candidate)) {
    throw new Error('本地文件不存在或已被移动。');
  }

  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('仅支持下载普通文件。');
  }

  const realFile = fs.realpathSync(candidate);
  const matchedRoot = normalizedRoots.find((root) => {
    const rel = path.relative(root, realFile);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!matchedRoot) {
    throw new Error('拒绝访问：文件不在授权工作目录范围内。');
  }

  const relPath = path.relative(matchedRoot, realFile).replace(/\\/g, '/');
  const segments = relPath.split('/');
  if (segments.some((seg) => !seg || seg.startsWith('.') || IGNORED_SCAN_DIRS.has(seg))) {
    throw new Error('拒绝下载隐藏目录或系统目录中的文件。');
  }
  if (SENSITIVE_NAME_RE.test(relPath)) {
    throw new Error('拒绝下载疑似包含凭据或敏感信息的文件。');
  }

  const filename = path.basename(realFile);
  const mime = getDeliverableMime(filename);
  if (!mime) {
    throw new Error(`不支持自动下载该文件类型：${filename}`);
  }
  if (lstat.size <= 0 || lstat.size > maxBytes) {
    throw new Error(`文件大小超出允许范围（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）。`);
  }

  return {
    filename,
    relativePath: relPath,
    localPath: realFile,
    mime,
    size: lstat.size,
  };
}

export function extractReferencedDeliverables(text, workspaceDir, {
  maxFiles = MAX_AUTO_DELIVERABLES,
  maxBytes = MAX_DELIVERABLE_BYTES,
} = {}) {
  if (!text || !workspaceDir) return [];
  const content = String(text);
  if (!content.includes('](')) return [];
  const found = [];
  const seen = new Set();
  const linkRe = /!?\[[^\]]*\]\((?:<([^>\r\n]+)>|([^)\r\n]+))\)/g;
  let match;
  while ((match = linkRe.exec(content)) !== null && found.length < maxFiles) {
    const rawPath = (match[1] || match[2] || '').trim();
    if (!rawPath || /^(?:https?:\/\/|mailto:|data:|#)/i.test(rawPath)) continue;
    try {
      const resolved = resolveAuthorizedLocalFile(rawPath, [workspaceDir], { maxBytes });
      if (!seen.has(resolved.localPath)) {
        seen.add(resolved.localPath);
        found.push(resolved);
      }
    } catch {
      // skip invalid/unauthorized/non-deliverable links
    }
  }
  return found;
}

export async function uploadDeliverables({
  files,
  memberId,
  hubUrl,
  authHeaders,
  fetchImpl = http1Fetch,
  logger = console,
}) {
  if (!Array.isArray(files) || files.length === 0 || !memberId || !hubUrl) return [];
  const base = String(hubUrl).replace(/\/+$/, '');
  const uploaded = [];

  for (const file of files) {
    if (!file || !file.localPath || !fs.existsSync(file.localPath)) continue;
    try {
      const buffer = fs.readFileSync(file.localPath);
      if (buffer.length === 0) continue;

      const presignRes = await fetchImpl(`${base}/api/attachments/presign`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          memberId,
          filename: file.filename,
          mime: file.mime,
          size: buffer.length,
          relativePath: file.relativePath || '',
        }),
      });
      if (!presignRes.ok) {
        logger.warn?.(`[web-agent-hub] deliverable presign rejected for ${file.filename} (HTTP ${presignRes.status})`);
        continue;
      }
      const presign = await presignRes.json();

      if (presign.mode === 'sas' && presign.uploadUrl) {
        // Direct PUT to signed Blob SAS URL without forwarding hub host auth headers
        const putRes = await fetchImpl(presign.uploadUrl, {
          method: 'PUT',
          headers: presign.headers || {
            'x-ms-blob-type': 'BlockBlob',
            'Content-Type': presign.mime || file.mime,
          },
          body: buffer,
        });
        if (!putRes.ok) {
          logger.warn?.(`[web-agent-hub] deliverable SAS upload failed for ${file.filename} (HTTP ${putRes.status})`);
          continue;
        }
        uploaded.push({
          attachmentId: presign.attachmentId,
          blobKey: presign.blobKey,
          filename: presign.filename || file.filename,
          relativePath: presign.relativePath || file.relativePath || '',
          mime: presign.mime || file.mime,
          size: buffer.length,
          url: presign.url,
        });
      } else {
        const inlineLimit = presign.maxBytes || 10 * 1024 * 1024;
        if (buffer.length > inlineLimit) {
          logger.warn?.(`[web-agent-hub] deliverable ${file.filename} exceeds inline upload limit (${inlineLimit} bytes)`);
          continue;
        }
        const uploadRes = await fetchImpl(`${base}/api/attachments`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            memberId,
            filename: file.filename,
            mime: file.mime,
            relativePath: file.relativePath || '',
            dataBase64: buffer.toString('base64'),
          }),
        });
        if (!uploadRes.ok) {
          logger.warn?.(`[web-agent-hub] deliverable inline upload failed for ${file.filename} (HTTP ${uploadRes.status})`);
          continue;
        }
        const saved = await uploadRes.json();
        uploaded.push(saved);
      }
    } catch (err) {
      logger.warn?.(`[web-agent-hub] failed to upload deliverable ${file.filename}:`, err && err.message ? err.message : err);
    }
  }

  return uploaded;
}
