import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DOC_FILES = Object.freeze([
  'AGENTS.md',
  'docs/architecture.md',
]);

const REPO_ROOT_PREFIXES = [
  'web/',
  'api/',
  'adapters/',
  'scripts/',
  'config/',
  'docs/',
  '.github/',
];

const STANDALONE_REPO_FILES = new Set(['AGENTS.md', 'package.json']);
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i;
const DISALLOWED_CHARS_RE = /[\s<>*?${}|;'"`\\]/;

function isCandidateRepoPath(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const cleaned = raw.trim().replace(/[),.:]+$/, '');
  if (!cleaned || cleaned.includes('://') || cleaned.includes('...')) return false;
  if (cleaned.startsWith('/') || cleaned.startsWith('./') || cleaned.startsWith('../') || cleaned.startsWith('~')) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(cleaned) || DISALLOWED_CHARS_RE.test(cleaned)) return false;
  if (/\bYYYY\b/.test(cleaned)) return false;
  if (STANDALONE_REPO_FILES.has(cleaned)) return true;
  if (!REPO_ROOT_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) return false;
  if (cleaned.endsWith('/')) return true;
  return FILE_EXT_RE.test(cleaned);
}

function normalizeLinkTarget(target) {
  const trimmed = String(target || '').trim();
  if (!trimmed || trimmed.startsWith('#') || /^(?:https?|mailto):/i.test(trimmed)) return '';
  return trimmed.split('#')[0].split('?')[0].replace(/^\.\//, '');
}

/**
 * Extracts repo-relative file/directory references from markdown links and inline code spans.
 * Skips fenced code blocks, URLs, globs, and placeholder templates.
 */
export function extractRepoPathReferences(markdown) {
  const source = String(markdown || '');
  const withoutFences = source.replace(/```[\s\S]*?```/g, '');
  const refs = new Set();

  for (const match of withoutFences.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const candidate = normalizeLinkTarget(match[1]);
    if (isCandidateRepoPath(candidate)) refs.add(candidate);
  }

  for (const match of withoutFences.matchAll(/`([^`\r\n]+)`/g)) {
    const span = match[1].trim();
    if (isCandidateRepoPath(span)) {
      refs.add(span);
      continue;
    }
    // Also inspect individual tokens inside short CLI commands like `node scripts/agent-risk-tier.mjs --json`.
    for (const token of span.split(/\s+/)) {
      const cleaned = token.replace(/^['"`(]+|['"`),.;:]+$/g, '');
      if (isCandidateRepoPath(cleaned)) refs.add(cleaned);
    }
  }

  return [...refs].sort();
}

export function discoverGuardedDocFiles(repoRoot, docFiles) {
  if (Array.isArray(docFiles)) return [...docFiles];
  const files = DEFAULT_DOC_FILES.filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
  const instructionsDir = path.join(repoRoot, '.github', 'instructions');
  if (fs.existsSync(instructionsDir)) {
    for (const ent of fs.readdirSync(instructionsDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.instructions.md')) {
        files.push(`.github/instructions/${ent.name}`);
      }
    }
  }
  return files.sort();
}

export function findBrokenDocPaths(repoRoot, docFiles) {
  const docs = discoverGuardedDocFiles(repoRoot, docFiles);
  const missing = [];
  let checkedPaths = 0;

  for (const doc of docs) {
    const fullDocPath = path.join(repoRoot, doc);
    if (!fs.existsSync(fullDocPath)) {
      missing.push({ doc, ref: doc, reason: 'doc_file_missing' });
      continue;
    }
    const content = fs.readFileSync(fullDocPath, 'utf8');
    const refs = extractRepoPathReferences(content);
    for (const ref of refs) {
      checkedPaths += 1;
      const target = path.join(repoRoot, ref);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) {
        missing.push({ doc, ref, reason: 'not_found' });
      } else if (ref.endsWith('/') && !stat.isDirectory()) {
        missing.push({ doc, ref, reason: 'expected_directory' });
      } else if (!ref.endsWith('/') && !stat.isFile()) {
        missing.push({ doc, ref, reason: 'expected_file' });
      }
    }
  }

  return { checkedDocs: docs.length, checkedPaths, missing };
}

export function verifyDocPathReferences(repoRoot, docFiles) {
  const result = findBrokenDocPaths(repoRoot, docFiles);
  if (result.missing.length > 0) {
    const lines = result.missing.map((item) => `  - ${item.doc}: ${item.ref} (${item.reason})`);
    throw new Error(
      `Documentation path references drifted from repository layout:\n${lines.join('\n')}\n`
      + 'Fix: update or remove stale paths in the listed markdown files so every referenced file/directory exists.',
    );
  }
  return result;
}
