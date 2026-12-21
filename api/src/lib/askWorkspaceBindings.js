'use strict';

const { hashSourceValue } = require('./superMasterSourceAttempt');

const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i;
const PATH_HASH = /^[a-f0-9]{64}$/;
const MAX_REMEMBERED_WORKSPACES = 40;
const MAX_BINDING_JSON_BYTES = 56 * 1024;
const MAX_LEGACY_MIXED_SEPARATORS = 8;

function canonicalAskWorkspacePath(path) {
  const raw = path.trim();
  if (!WINDOWS_DRIVE_PATH.test(raw)) return raw;
  const rooted = raw.slice(2).replace(/[\\/]+/g, '/').replace(/\/$/, '') || '/';
  return `${raw[0].toLowerCase()}:${rooted}`;
}

function matchesAskWorkspacePathHash(path, pathHash) {
  if (!PATH_HASH.test(pathHash || '')) return false;
  const raw = path.trim();
  const canonical = canonicalAskWorkspacePath(raw);
  const matches = (candidate) => hashSourceValue(candidate) === pathHash;
  if (matches(raw) || (canonical !== raw && matches(canonical))) return true;
  if (!WINDOWS_DRIVE_PATH.test(raw)) return false;

  const components = canonical.slice(3).split('/');
  const forms = new Set([raw.slice(2).replace(/[\\/]+$/, ''), canonical.slice(2), canonical.slice(2).replaceAll('/', '\\')]);
  // Legacy digests contain the adapter's literal spelling. Bound mixed-spelling
  // checks; new digests are canonical regardless of path depth.
  if (components.length <= MAX_LEGACY_MIXED_SEPARATORS) {
    let spellings = [''];
    for (const component of components) {
      spellings = spellings.flatMap((prefix) => [`${prefix}/${component}`, `${prefix}\\${component}`]);
    }
    for (const spelling of spellings) forms.add(spelling);
  }
  const trailers = ['', '/', '\\', '//', '\\\\', '/\\', '\\/'];
  for (const drive of [canonical[0], canonical[0].toUpperCase()]) {
    for (const form of forms) {
      if (!form) continue; // "C:" is not an absolute path.
      for (const suffix of trailers) {
        if (matches(`${drive}:${form}${suffix}`)) return true;
      }
    }
  }
  return false;
}

function observedBindings(tree) {
  const bindings = new Map();
  for (const ws of Array.isArray(tree) ? tree : []) {
    const workspaceId = ws?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 80) continue;
    const path = typeof ws.path === 'string' ? ws.path.trim() : '';
    const repo = typeof ws.git?.repo === 'string' ? ws.git.repo : '';
    const remoteHost = typeof ws.git?.remoteHost === 'string' ? ws.git.remoteHost : '';
    const binding = path && path.length <= 260 && repo && repo.length <= 1024 && remoteHost.length <= 120
      ? { workspaceId, path, git: { repo, remoteHost } } : { workspaceId };
    bindings.set(workspaceId, bindings.has(workspaceId) ? { workspaceId, ambiguous: true } : binding);
  }
  return bindings;
}

function nextAskWorkspaceBindings(tree, previous) {
  if (!Array.isArray(tree) && previous.askWorkspaceBindings) return previous.askWorkspaceBindings;
  if (!Array.isArray(tree)) tree = previous.workspaceTree;
  const observed = observedBindings(tree);
  // Omission isn't an observation. Keep the last positive or negative binding
  // for absent IDs. Eviction removes proof; it never reauthorizes an old route.
  const known = previous.askWorkspaceBindings ?? [...observedBindings(previous.workspaceTree).values()];
  const kept = [];
  let utf8 = 2, utf16 = 4;
  for (const binding of [...observed.values(), ...known.filter(({ workspaceId }) => !observed.has(workspaceId))]) {
    const json = JSON.stringify(binding);
    utf8 += Buffer.byteLength(json) + 1;
    utf16 += 2 * (json.length + 1);
    if (kept.length >= MAX_REMEMBERED_WORKSPACES || Math.max(utf8, utf16) > MAX_BINDING_JSON_BYTES) break;
    kept.push(binding);
  }
  return kept;
}

module.exports = { canonicalAskWorkspacePath, matchesAskWorkspacePathHash, nextAskWorkspaceBindings };
