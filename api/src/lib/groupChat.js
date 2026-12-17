'use strict';

const crypto = require('node:crypto');
const { sanitizeId } = require('./protocol');
const { isAdoGitHost, parseAdoGitRepo } = require('./adoGit.cjs');

const MAX_ROOM_PARTICIPANTS = 8;
const MAX_ALL_FANOUT = MAX_ROOM_PARTICIPANTS;
const DEFAULT_MAX_PARALLEL_WORKERS = 5;
const MAX_LEAD_PARALLEL_WORKERS = DEFAULT_MAX_PARALLEL_WORKERS;
const MAX_ALLOWED_PARALLEL_WORKERS = MAX_ROOM_PARTICIPANTS;
const DEFAULT_MAX_HOPS = 5;
const MAX_ALLOWED_HOPS = 20;
const DEFAULT_BATCH_TIMEOUT_MS = 180 * 1000;
const DEFAULT_INLINE_MESSAGE_MAX_BYTES = 4096; // 4 KiB UTF-8 per single message
const DEFAULT_ENVELOPE_INLINE_BUDGET_BYTES = 16384; // 16 KiB UTF-8 total inline budget per wakeup
const ROOM_TIMELINE_LIST_LIMIT = 500;
const DEFAULT_TIMELINE_PAGE_BYTES = 8192; // 8 KiB UTF-8 default page size for on-demand reading
const MAX_TIMELINE_PAGE_BYTES = 65536; // 64 KiB hard upper bound per page
const MAX_TRACKED_OUT_OF_ORDER_READ_IDS = 100;
const MAX_ROLE_PROMPT_CHARS = 4000;
const MAX_PEER_ROLE_SUMMARY_CHARS = 120;
const MAX_ROOM_TOOLKITS = 5;

const SAFE_REPO_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const GITHUB_REPO_SHORTHAND_RE = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})(?:\.git)?$/;
const SAFE_REPO_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,120}[a-zA-Z0-9])?$/;
const SAFE_GIT_REF_RE = /^[a-zA-Z0-9._/-]{1,120}$/;

function getPresetToolkits(env = process.env) {
  const raw = String((env && env.HUB_PRESET_TOOLKITS_JSON) || '').trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('HUB_PRESET_TOOLKITS_JSON contains invalid JSON.');
  }
  if (!Array.isArray(parsed)) throw new Error('HUB_PRESET_TOOLKITS_JSON must be an array.');
  const ids = new Set();
  const repos = new Set();
  return parsed.map((item, index) => {
    const invalid = () => new Error(`Invalid toolkit at HUB_PRESET_TOOLKITS_JSON index ${index}.`);
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || sanitizeId(id) !== id || ids.has(id) || typeof item.repo !== 'string') throw invalid();
    if (['url', 'ref', 'name', 'description'].some((key) => key in item && typeof item[key] !== 'string')
      || ('readOnly' in item && item.readOnly !== true)) throw invalid();
    let spec;
    try {
      spec = normalizeGitRepoSpec(item);
      const repo = item.repo.trim().toLowerCase();
      if (!spec || (repo !== spec.repo && normalizeGitRepoSpec(item.repo)?.repo !== spec.repo) || repos.has(spec.repo)) {
        throw invalid();
      }
    } catch {
      throw invalid();
    }
    ids.add(id);
    repos.add(spec.repo);
    return {
      id,
      ...spec,
      name: String(item.name || id).trim(),
      description: String(item.description || '').trim(),
      readOnly: true,
    };
  });
}

function assertSafeRepoSegment(seg, label) {
  const s = String(seg || '').trim();
  if (!s || s === '.' || s === '..' || s.includes('..') || !SAFE_REPO_SEGMENT_RE.test(s)) {
    throw new Error(`非法的仓库${label}标识：${s || '(空)'}`);
  }
  return s;
}

function validateGitRef(rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref) return '';
  if (
    ref.startsWith('-')
    || ref.startsWith('/')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.includes('..')
    || ref.includes('@{')
    || ref.includes('//')
    || ref.includes('\\')
    || ref.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))
    || !SAFE_GIT_REF_RE.test(ref)
  ) {
    throw new Error(`非法的分支或基准 commit：${ref}`);
  }
  return ref;
}

function normalizeGitRepoSpec(raw) {
  if (!raw) return null;
  let rawUrl = '';
  let rawRef = '';
  if (typeof raw === 'string') {
    rawUrl = raw;
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    rawUrl = String(raw.url || raw.repo || '');
    rawRef = String(raw.ref || '').trim();
  }
  const ado = parseAdoGitRepo(rawUrl);
  if (ado) {
    const ref = validateGitRef(rawRef);
    return { repo: ado.repo, url: ado.url, ...(ref ? { ref } : {}) };
  }
  const hasControl = /[\x00-\x1f\x7f-\x9f]/.test(rawUrl);
  rawUrl = rawUrl.trim();
  if (!rawUrl) return null;
  if (hasControl || /[\s"'`$|;&<>()\\]/.test(rawUrl) || rawUrl.startsWith('-')
    || /\/(?:\.|%2e){1,2}(?=\/|$)/i.test(rawUrl.split(/[?#]/, 1)[0])) {
    throw new Error('仓库地址包含非法字符或格式不受支持。');
  }

  let host = '';
  let owner = '';
  let name = '';
  let cloneUrl = '';

  const shorthandMatch = GITHUB_REPO_SHORTHAND_RE.exec(rawUrl);
  if (shorthandMatch) {
    host = 'github.com';
    owner = assertSafeRepoSegment(shorthandMatch[1], 'Owner');
    name = assertSafeRepoSegment(shorthandMatch[2].replace(/\.git$/i, ''), '名称');
    cloneUrl = `https://github.com/${owner}/${name}.git`;
  } else if (/^git@([^:/]+):([^/]+)\/(.+)$/.test(rawUrl)) {
    const m = /^git@([^:/]+):([^/]+)\/(.+)$/.exec(rawUrl);
    host = String(m[1] || '').toLowerCase();
    if (!SAFE_REPO_HOST_RE.test(host) || isAdoGitHost(host)) {
      throw new Error(`非法的 Git 远端主机名：${host}`);
    }
    const rawName = String(m[3] || '').replace(/\/+$/, '').replace(/\.git$/i, '');
    if (rawName.includes('/')) {
      throw new Error('仅支持两段式仓库路径（owner/repo）。');
    }
    owner = assertSafeRepoSegment(m[2], 'Owner');
    name = assertSafeRepoSegment(rawName, '名称');
    cloneUrl = `git@${host}:${owner}/${name}.git`;
  } else {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('仓库地址格式无效，请使用 owner/repo、https:// 或 git@host:owner/repo 格式。');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') {
      throw new Error(`仅允许 https:// 或 ssh:// 协议的 Git 仓库（不支持 ${parsed.protocol}）。`);
    }
    host = String(parsed.hostname || '').toLowerCase();
    if (!SAFE_REPO_HOST_RE.test(host) || isAdoGitHost(host)) {
      throw new Error(`非法的 Git 远端主机名：${host}`);
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (parts.length !== 2) {
      throw new Error('仓库地址需包含完整的 owner/repo 路径。');
    }
    owner = assertSafeRepoSegment(parts[0], 'Owner');
    name = assertSafeRepoSegment(parts[1].replace(/\.git$/i, ''), '名称');
    cloneUrl = parsed.protocol === 'ssh:'
      ? `ssh://git@${host}${parsed.port ? `:${parsed.port}` : ''}/${owner}/${name}.git`
      : `https://${host}${parsed.port ? `:${parsed.port}` : ''}/${owner}/${name}.git`;
  }

  const ref = validateGitRef(rawRef);
  const canonicalRepo = host === 'github.com'
    ? `${owner.toLowerCase()}/${name.toLowerCase()}`
    : `${host}/${owner.toLowerCase()}/${name.toLowerCase()}`;

  return {
    repo: canonicalRepo,
    url: cloneUrl,
    ...(ref ? { ref } : {}),
  };
}

function normalizeToolkits(rawToolkits, env = process.env) {
  if (!Array.isArray(rawToolkits) || rawToolkits.length === 0) return [];
  let presets;
  let catalogError;
  const loadPresets = ({ optional = false } = {}) => {
    if (!presets && !catalogError) {
      try {
        presets = getPresetToolkits(env);
      } catch (error) {
        catalogError = error;
      }
    }
    if (catalogError && !optional) throw catalogError;
    return presets || [];
  };
  const out = [];
  const seenRepos = new Set();
  for (const item of rawToolkits) {
    if (out.length >= MAX_ROOM_TOOLKITS) break;
    let preset = null;
    let spec = null;
    let rawId = '';
    let rawName = '';
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.includes('/')) {
        spec = normalizeGitRepoSpec(trimmed);
        if (GITHUB_REPO_SHORTHAND_RE.test(trimmed)) {
          // Shorthand is also valid manual input when the catalog is broken.
          preset = loadPresets({ optional: true }).find((p) => p.repo === spec.repo) || null;
        }
      } else {
        preset = loadPresets().find((p) => p.id === trimmed) || null;
      }
      if (preset) {
        spec = { repo: preset.repo, url: preset.url, ref: preset.ref };
        rawId = preset.id;
        rawName = preset.name;
      } else if (!spec) {
        spec = normalizeGitRepoSpec(trimmed);
      }
    } else if (item && typeof item === 'object') {
      const idStr = String(item.id || '').trim();
      preset = idStr && !item.url && !item.repo ? loadPresets().find((p) => p.id === idStr) || null : null;
      if (preset) {
        spec = { repo: preset.repo, url: preset.url, ref: item.ref ? validateGitRef(item.ref) : preset.ref };
      } else {
        spec = normalizeGitRepoSpec(item);
      }
      rawId = idStr || (preset ? preset.id : '');
      rawName = String(item.name || (preset ? preset.name : '')).trim();
    }
    if (!spec || seenRepos.has(spec.repo)) continue;
    seenRepos.add(spec.repo);
    const id = sanitizeId(rawId || spec.repo.split('/').pop(), spec.repo.replace(/[^a-zA-Z0-9._-]/g, '-'));
    const name = (rawName || (preset && preset.name) || spec.repo.split('/').pop() || spec.repo).slice(0, 60);
    out.push({
      id,
      name,
      repo: spec.repo,
      url: spec.url,
      ...(spec.ref ? { ref: spec.ref } : {}),
      readOnly: true,
    });
  }
  return out;
}

function matchWorkspaceForRepo(workspaceTree, targetRepo, {
  preferredWorkspaceId = '',
  hiddenWorkspaceIds = [],
} = {}) {
  const repoKeyFor = (value) => parseAdoGitRepo(value)?.repo || String(value || '').trim().toLowerCase();
  const repoKey = repoKeyFor(targetRepo);
  if (!repoKey) return { status: 'none', matched: null, candidates: [] };
  const hiddenSet = new Set((Array.isArray(hiddenWorkspaceIds) ? hiddenWorkspaceIds : []).map(String));
  const tree = Array.isArray(workspaceTree) ? workspaceTree : [];
  const candidates = tree.filter((ws) => {
    if (!ws || !ws.workspaceId || !ws.path || hiddenSet.has(String(ws.workspaceId))) return false;
    if (ws.git && ws.git.repo) {
      return repoKeyFor(ws.git.repo) === repoKey;
    }
    // Compatibility fallback for older host adapters that have not yet reported ws.git
    return String(ws.workspaceId).trim().toLowerCase() === repoKey
      || String(ws.title || '').trim().toLowerCase() === repoKey;
  });
  if (candidates.length === 0) {
    return { status: 'needs_init', matched: null, candidates: [] };
  }
  if (preferredWorkspaceId) {
    const exact = candidates.find((ws) => String(ws.workspaceId) === String(preferredWorkspaceId));
    if (exact) {
      return { status: 'ready', matched: exact, candidates };
    }
  }
  if (candidates.length === 1) {
    return { status: 'ready', matched: candidates[0], candidates };
  }
  return { status: 'ambiguous', matched: null, candidates };
}

function summarizeRolePrompt(raw, maxChars = MAX_PEER_ROLE_SUMMARY_CHARS) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function resolveBatchTimeoutMs(env = process.env) {
  const raw = Number(env && env.HUB_ROOM_BATCH_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 5000 && raw <= 15 * 60 * 1000) {
    return Math.floor(raw);
  }
  return DEFAULT_BATCH_TIMEOUT_MS;
}

function computeMaxTotalTurns(
  participantCount = 2,
  maxRounds = DEFAULT_MAX_HOPS,
  maxParallel = DEFAULT_MAX_PARALLEL_WORKERS,
) {
  const p = Math.max(1, Number(participantCount || 1));
  const r = Math.max(0, Number(maxRounds || 0));
  const pw = clampMaxParallelWorkers(maxParallel, DEFAULT_MAX_PARALLEL_WORKERS);
  return Math.min(120, Math.max(6, p + (r * pw) + r + 3));
}

function resolveParticipantHostId(participantId, participantConfigs = {}) {
  const pid = sanitizeId(participantId);
  if (!pid) return '';
  const cfg = (participantConfigs && typeof participantConfigs === 'object' && !Array.isArray(participantConfigs))
    ? participantConfigs[pid]
    : null;
  const rawHostId = cfg && typeof cfg === 'object' ? sanitizeId(cfg.hostId) : '';
  return rawHostId || pid;
}

function getRoomHostIds(sessionOrParticipants, participantConfigs = null) {
  const participants = Array.isArray(sessionOrParticipants)
    ? sessionOrParticipants
    : (sessionOrParticipants && Array.isArray(sessionOrParticipants.participants) ? sessionOrParticipants.participants : []);
  const cfgs = participantConfigs !== null
    ? participantConfigs
    : (sessionOrParticipants && sessionOrParticipants.participantConfigs ? sessionOrParticipants.participantConfigs : {});
  const seen = new Set();
  const out = [];
  for (const pid of participants) {
    const hid = resolveParticipantHostId(pid, cfgs);
    if (!hid || seen.has(hid)) continue;
    seen.add(hid);
    out.push(hid);
  }
  return out;
}

function normalizeLeadHostId(rawLeadHostId, participants = []) {
  const lead = sanitizeId(rawLeadHostId);
  if (!lead) return '';
  if (!Array.isArray(participants) || !participants.includes(lead)) {
    throw new Error(`群主成员「${lead}」必须属于当前群聊成员。`);
  }
  return lead;
}

function normalizeParticipants(rawList) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    const id = sanitizeId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_ROOM_PARTICIPANTS) break;
  }
  return out;
}

function normalizeParticipantConfigs(rawConfigs, participants = [], {
  hostMap = new Map(),
  nodeMap = new Map(),
  member = null,
  prevConfigs = {},
  projectRepo = null,
} = {}) {
  const out = {};
  const input = (rawConfigs && typeof rawConfigs === 'object' && !Array.isArray(rawConfigs)) ? rawConfigs : {};
  const prev = (prevConfigs && typeof prevConfigs === 'object') ? prevConfigs : {};
  const isOwner = Boolean(member && member.role === 'owner');
  const boundRepoKey = (projectRepo && typeof projectRepo === 'object' && projectRepo.repo)
    ? String(projectRepo.repo).trim().toLowerCase()
    : '';

  for (const pid of participants) {
    const raw = (input[pid] && typeof input[pid] === 'object') ? input[pid] : {};
    const oldCfg = (prev[pid] && typeof prev[pid] === 'object') ? prev[pid] : {};
    const hostId = sanitizeId(raw.hostId) || sanitizeId(oldCfg.hostId) || pid;
    const host = hostMap.get(hostId) || null;
    const node = nodeMap.get(hostId) || null;
    const displayName = typeof raw.displayName === 'string'
      ? raw.displayName.trim().slice(0, 60)
      : '';

    // 1. Model: validate against backing host's reported models if available
    let model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 80) : '';
    if (model && host && Array.isArray(host.models) && host.models.length > 0 && !host.models.includes(model)) {
      throw new Error(`节点「${(node && node.displayName) || hostId}」不支持所选模型：${model}`);
    }

    // 2. Workspace:
    //    - When projectRepo is bound: auto-match strictly by git.repo (never silently fall back to unrelated workspace!)
    //    - When projectRepo is not bound: Phase A binds strictly to synced workspaceTree entries (with hiddenWorkspaces ACL check)
    let workspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId.trim().slice(0, 80) : '';
    let workspacePath = '';
    let workspaceTitle = '';
    let matchedRepo = '';
    let repoStatus = '';

    const hiddenMap = (node && node.hiddenWorkspaces && typeof node.hiddenWorkspaces === 'object') ? node.hiddenWorkspaces : {};
    const hiddenForMember = (!isOwner && member && Array.isArray(hiddenMap[member.memberId]))
      ? hiddenMap[member.memberId]
      : [];
    const tree = (host && Array.isArray(host.workspaceTree)) ? host.workspaceTree : [];

    if (boundRepoKey) {
      if (workspaceId && hiddenForMember.includes(workspaceId)) {
        throw new Error(`无权在节点「${(node && node.displayName) || hostId}」选择受限工作目录。`);
      }
      const match = matchWorkspaceForRepo(tree, boundRepoKey, {
        preferredWorkspaceId: workspaceId || (oldCfg.matchedRepo === boundRepoKey ? oldCfg.workspaceId : ''),
        hiddenWorkspaceIds: hiddenForMember,
      });
      if (match.status === 'ready' && match.matched) {
        workspaceId = String(match.matched.workspaceId).slice(0, 80);
        workspacePath = String(match.matched.path || '').trim().slice(0, 260);
        workspaceTitle = String(match.matched.title || '').trim().slice(0, 60);
        matchedRepo = boundRepoKey;
        repoStatus = 'ready';
      } else if (match.status === 'ambiguous') {
        workspaceId = '';
        repoStatus = 'ambiguous';
      } else if (tree.length === 0 && oldCfg.matchedRepo === boundRepoKey && oldCfg.workspacePath) {
        // Preserve previously matched repo workspace if host is temporarily offline
        workspaceId = String(oldCfg.workspaceId || '').slice(0, 80);
        workspacePath = String(oldCfg.workspacePath).trim().slice(0, 260);
        workspaceTitle = String(oldCfg.workspaceTitle || '').trim().slice(0, 60);
        matchedRepo = boundRepoKey;
        repoStatus = 'offline';
      } else {
        workspaceId = '';
        repoStatus = 'needs_init';
      }
    } else if (workspaceId) {
      if (hiddenForMember.includes(workspaceId)) {
        throw new Error(`无权在节点「${(node && node.displayName) || hostId}」选择受限工作目录。`);
      }
      const found = tree.find((w) => w && String(w.workspaceId) === workspaceId);
      if (found && found.path) {
        workspacePath = String(found.path).trim().slice(0, 260);
        workspaceTitle = String(found.title || '').trim().slice(0, 60);
      } else if (oldCfg.workspaceId === workspaceId && oldCfg.workspacePath) {
        // Preserve previously resolved workspace if host is temporarily offline
        workspacePath = String(oldCfg.workspacePath).trim().slice(0, 260);
        workspaceTitle = String(oldCfg.workspaceTitle || '').trim().slice(0, 60);
      } else {
        workspaceId = '';
      }
    }

    // 3. Role prompt (group-scoped Custom Prompt, preserving multi-line formatting)
    const rolePrompt = typeof raw.rolePrompt === 'string'
      ? raw.rolePrompt.replace(/\r\n?/g, '\n').trim().slice(0, MAX_ROLE_PROMPT_CHARS)
      : '';

    // 4. Auto-increment sessionEpoch whenever model, workspacePath, or backing hostId changes so underlying Session forks cleanly
    const prevEpoch = Number.isFinite(Number(oldCfg.sessionEpoch)) ? Math.max(0, Math.floor(Number(oldCfg.sessionEpoch))) : 0;
    const prevHostId = sanitizeId(oldCfg.hostId) || pid;
    const changed = (String(oldCfg.model || '') !== model)
      || (String(oldCfg.workspacePath || '') !== workspacePath)
      || (prevHostId !== hostId);
    const sessionEpoch = (Object.keys(oldCfg).length > 0 && changed) ? prevEpoch + 1 : prevEpoch;
    const storeHostId = hostId && hostId !== pid;

    if (storeHostId || displayName || model || workspaceId || workspacePath || rolePrompt || repoStatus || sessionEpoch > 0) {
      out[pid] = {
        ...(storeHostId ? { hostId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(model ? { model } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspacePath ? { workspacePath } : {}),
        ...(workspaceTitle ? { workspaceTitle } : {}),
        ...(matchedRepo ? { matchedRepo } : {}),
        ...(repoStatus ? { repoStatus } : {}),
        ...(rolePrompt ? { rolePrompt } : {}),
        ...(sessionEpoch > 0 ? { sessionEpoch } : {}),
      };
    }
  }
  return out;
}

function clampMaxHops(raw, fallback = DEFAULT_MAX_HOPS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_ALLOWED_HOPS, Math.floor(n)));
}

function clampMaxParallelWorkers(raw, fallback = DEFAULT_MAX_PARALLEL_WORKERS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_ALLOWED_PARALLEL_WORKERS, Math.floor(n)));
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse @mentions against room participants.
 * Matches `@all` / `@所有人` / `@大家`, plus `@displayName`, `@participantId`, and unique `@hostId` (longest-first).
 * Deduplicates strictly by participantId so multiple roles on the same host can be routed independently.
 */
function parseRoomMentions(
  text,
  participantInfos = [],
  { allowAll = true, allowBareAtAll = false, excludeHostId = '', excludeParticipantId = '', maxFanout = MAX_ALL_FANOUT } = {},
) {
  const raw = String(text || '');
  const excluded = sanitizeId(excludeParticipantId || excludeHostId);
  const eligible = (Array.isArray(participantInfos) ? participantInfos : [])
    .filter((p) => {
      if (!p) return false;
      const pid = sanitizeId(p.participantId || p.hostId);
      return Boolean(pid && pid !== excluded);
    });

  const unbounded = maxFanout === null || maxFanout === Infinity;
  const fanoutLimit = unbounded
    ? eligible.length
    : (Number.isFinite(Number(maxFanout)) && Number(maxFanout) > 0 ? Math.floor(Number(maxFanout)) : MAX_ALL_FANOUT);

  const explicitAllMatch = allowAll
    && /(?:^|[\s(（[【,，。！？:：])@(?:all|所有人|大家)(?=$|[\s)）\]】,，。！？:：])/i.test(raw);
  const bareAtMatch = allowAll && allowBareAtAll
    && /(?:^|[\s(（[【,，。！？:：])@(?=$|[\s)）\]】,，。！？:：])/.test(raw);
  if (explicitAllMatch || bareAtMatch) {
    const allIds = eligible.map((p) => sanitizeId(p.participantId || p.hostId));
    return {
      isAll: true,
      mentionedHostIds: allIds.slice(0, fanoutLimit),
      mentionedParticipantIds: allIds.slice(0, fanoutLimit),
      truncatedHostIds: allIds.slice(fanoutLimit),
      truncatedParticipantIds: allIds.slice(fanoutLimit),
    };
  }

  // Count how many eligible participants share each backing hostId so ambiguous hostIds do not hijack mentions
  const hostIdCounts = new Map();
  for (const p of eligible) {
    const hid = sanitizeId(p.hostId || p.participantId);
    if (hid) hostIdCounts.set(hid, (hostIdCounts.get(hid) || 0) + 1);
  }

  // Build candidate match tokens sorted by descending length so names with spaces win over prefixes
  const candidates = [];
  for (const p of eligible) {
    const pid = sanitizeId(p.participantId || p.hostId);
    const hid = sanitizeId(p.hostId || p.participantId);
    const name = String(p.displayName || '').trim();
    if (name) candidates.push({ token: name, participantId: pid });
    if (pid && pid.toLowerCase() !== name.toLowerCase()) {
      candidates.push({ token: pid, participantId: pid });
    }
    if (hid && hid !== pid && hid.toLowerCase() !== name.toLowerCase() && (hostIdCounts.get(hid) || 0) === 1) {
      candidates.push({ token: hid, participantId: pid });
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length);

  const hits = []; // { index, participantId }
  const seenParticipants = new Set();
  for (const cand of candidates) {
    if (seenParticipants.has(cand.participantId)) continue;
    const re = new RegExp(`(?:^|[\\s(（[【,，。！？:：])@${escapeRegExp(cand.token)}(?=$|[\\s)）\\]】,，。！？:：])`, 'i');
    const m = re.exec(raw);
    if (m) {
      seenParticipants.add(cand.participantId);
      hits.push({ index: m.index, participantId: cand.participantId });
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const matchedIds = hits.map((h) => h.participantId);
  return {
    isAll: false,
    mentionedHostIds: matchedIds,
    mentionedParticipantIds: matchedIds,
    truncatedHostIds: [],
    truncatedParticipantIds: [],
  };
}

/**
 * Determine which room agent(s) should respond to a human message.
 */
function resolveInitialRoomTargets({
  prompt,
  explicitTargetHostIds = [],
  participants = [],
  participantInfos = [],
  leadHostId = '',
  autoSummarizeAll = false,
  maxFanout = MAX_ALL_FANOUT,
}) {
  const fanoutLimit = Number.isFinite(Number(maxFanout)) && Number(maxFanout) > 0
    ? Math.floor(Number(maxFanout))
    : MAX_ALL_FANOUT;
  const validSet = new Set(participants);
  const explicit = normalizeParticipants(explicitTargetHostIds).filter((id) => validSet.has(id));
  if (explicit.length > 0) {
    return {
      targetHostIds: explicit.slice(0, fanoutLimit),
      truncatedHostIds: explicit.slice(fanoutLimit),
      reason: 'explicit',
    };
  }

  const parsed = parseRoomMentions(prompt, participantInfos, { allowAll: true, allowBareAtAll: true, maxFanout: Infinity });
  if (parsed.mentionedHostIds.length > 0) {
    const cleanLead = sanitizeId(leadHostId);
    const hasValidLead = Boolean(cleanLead && validSet.has(cleanLead));

    // Under autoSummarizeAll, the lead summarizes at the end and must not consume a non-lead discussion slot.
    if (parsed.isAll && autoSummarizeAll && hasValidLead) {
      const nonLeadIds = parsed.mentionedHostIds.filter((id) => id !== cleanLead);
      const selectedNonLeads = nonLeadIds.slice(0, fanoutLimit);
      const truncatedHostIds = nonLeadIds.slice(fanoutLimit);
      return {
        targetHostIds: [...selectedNonLeads, cleanLead],
        truncatedHostIds,
        reason: 'mention_all',
      };
    }

    let targets = parsed.mentionedHostIds.slice(0, fanoutLimit);
    let truncatedHostIds = parsed.mentionedHostIds.slice(fanoutLimit);
    if (parsed.isAll && hasValidLead && !targets.includes(cleanLead)) {
      if (targets.length >= fanoutLimit) {
        const displaced = targets[fanoutLimit - 1];
        targets = [...targets.slice(0, fanoutLimit - 1), cleanLead];
        truncatedHostIds = [displaced, ...truncatedHostIds.filter((id) => id !== cleanLead)];
      } else {
        targets.push(cleanLead);
        truncatedHostIds = truncatedHostIds.filter((id) => id !== cleanLead);
      }
    }
    return {
      targetHostIds: targets,
      truncatedHostIds,
      reason: parsed.isAll ? 'mention_all' : 'mention',
    };
  }

  const cleanLead = sanitizeId(leadHostId);
  if (cleanLead && validSet.has(cleanLead)) {
    return { targetHostIds: [cleanLead], truncatedHostIds: [], reason: 'lead_default' };
  }

  // Without an explicit @mention and without a leadHostId, stay silent so agents do not hijack human chat.
  return { targetHostIds: [], truncatedHostIds: [], reason: 'no_mention' };
}

/**
 * Resolve up to MAX_LEAD_PARALLEL_WORKERS distinct non-lead workers dispatched by the Lead.
 * Strictly forbids @all, self-mention, dispatching during lead_summary, and exceeding round/turn budgets.
 */
function resolveLeadWorkerTargets({
  replyText,
  leadHostId,
  participantInfos = [],
  hopChain = null,
  maxHops = DEFAULT_MAX_HOPS,
  maxParallelWorkers = DEFAULT_MAX_PARALLEL_WORKERS,
}) {
  const cleanLead = sanitizeId(leadHostId);
  if (!cleanLead || !hopChain || hopChain.stopped) return null;

  const maxRounds = clampMaxHops(hopChain.maxRounds !== undefined ? hopChain.maxRounds : maxHops, DEFAULT_MAX_HOPS);
  const maxParallel = clampMaxParallelWorkers(
    hopChain.maxParallelWorkers !== undefined ? hopChain.maxParallelWorkers : maxParallelWorkers,
    DEFAULT_MAX_PARALLEL_WORKERS,
  );
  const roundsUsed = Number(hopChain.roundsUsed || 0);
  if (maxRounds <= 0 || roundsUsed >= maxRounds) {
    return { targetHostIds: [], blockedReason: 'round_budget_exhausted', nextRoundDepth: roundsUsed, maxRounds };
  }

  const maxTotalTurns = Number(
    hopChain.maxTotalTurns || computeMaxTotalTurns(participantInfos.length, maxRounds, maxParallel),
  );
  const turnsUsed = Number(hopChain.turnsUsed || 0);
  // Reserve 1 turn for the final Lead summary after the worker batch completes
  const availableWorkerSlots = Math.min(maxParallel, maxTotalTurns - turnsUsed - 1);
  if (availableWorkerSlots <= 0) {
    return { targetHostIds: [], blockedReason: 'turn_budget_exhausted', nextRoundDepth: roundsUsed, maxRounds };
  }

  // Agents are strictly forbidden from broadcasting @all
  const allCheck = parseRoomMentions(replyText, participantInfos, { allowAll: true, excludeHostId: cleanLead });
  if (allCheck.isAll) {
    return { targetHostIds: [], blockedReason: 'agent_all_forbidden', nextRoundDepth: roundsUsed, maxRounds };
  }

  const parsed = parseRoomMentions(replyText, participantInfos, {
    allowAll: false,
    excludeHostId: cleanLead,
  });
  if (parsed.mentionedHostIds.length === 0) return null;

  return {
    targetHostIds: parsed.mentionedHostIds.slice(0, availableWorkerSlots),
    nextRoundDepth: roundsUsed + 1,
    maxRounds,
    blockedReason: '',
  };
}

function summarizeBatchState(batch) {
  if (!batch || typeof batch !== 'object') return null;
  const taskEntries = (batch.tasks && typeof batch.tasks === 'object') ? Object.entries(batch.tasks) : [];
  let completed = 0;
  let failed = 0;
  let timedOut = 0;
  let cancelled = 0;
  let pending = 0;
  const terminalTurnIds = [];
  for (const [key, t] of taskEntries) {
    if (!t) continue;
    const tid = t.turnId || key;
    if (t.status === 'completed') {
      completed += 1;
      if (tid) terminalTurnIds.push(tid);
    } else if (t.status === 'failed') {
      failed += 1;
      if (tid) terminalTurnIds.push(tid);
    } else if (t.status === 'timed_out') {
      timedOut += 1;
      if (tid) terminalTurnIds.push(tid);
    } else if (t.status === 'cancelled') {
      cancelled += 1;
      if (tid) terminalTurnIds.push(tid);
    } else {
      pending += 1;
    }
  }
  return {
    batchId: batch.batchId || '',
    kind: batch.kind || 'worker_batch',
    total: taskEntries.length,
    completed,
    failed,
    timedOut,
    cancelled,
    pending,
    terminalTurnIds,
    skippedHosts: Array.isArray(batch.skippedHosts) ? batch.skippedHosts : [],
    summaryTriggered: Boolean(batch.summaryTriggered),
    summaryTurnId: batch.summaryTurnId || '',
    deadlineAt: batch.deadlineAt || '',
  };
}

function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

function sha256Utf8(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveInlineMessageMaxBytes(override, env = process.env) {
  const raw = override !== undefined && override !== null && override !== ''
    ? Number(override)
    : Number(env && env.HUB_GROUP_INLINE_MESSAGE_MAX_BYTES);
  if (Number.isFinite(raw) && raw >= 256 && raw <= 65536) {
    return Math.floor(raw);
  }
  return DEFAULT_INLINE_MESSAGE_MAX_BYTES;
}

function resolveEnvelopeInlineBudgetBytes(override, env = process.env) {
  const raw = override !== undefined && override !== null && override !== ''
    ? Number(override)
    : Number(env && env.HUB_GROUP_ENVELOPE_INLINE_BUDGET_BYTES);
  if (Number.isFinite(raw) && raw >= 1024 && raw <= 262144) {
    return Math.floor(raw);
  }
  return DEFAULT_ENVELOPE_INLINE_BUDGET_BYTES;
}

function resolveTimelinePageBytes(override, env = process.env) {
  const raw = override !== undefined && override !== null && override !== ''
    ? Number(override)
    : Number(env && env.HUB_GROUP_TIMELINE_PAGE_BYTES);
  if (Number.isFinite(raw) && raw >= 256 && raw <= MAX_TIMELINE_PAGE_BYTES) {
    return Math.floor(raw);
  }
  return DEFAULT_TIMELINE_PAGE_BYTES;
}

/**
 * Slice a UTF-8 buffer or string by byte offset and byte limit without splitting
 * multi-byte UTF-8 characters across page boundaries.
 */
function sliceUtf8Page(input, offset = 0, limit = DEFAULT_TIMELINE_PAGE_BYTES) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'utf8');
  const totalBytes = buf.length;
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  const parsedOffset = Number(offset);
  if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
    throw new Error('Invalid offset: must be a non-negative integer.');
  }
  const safeOffset = Math.min(parsedOffset, totalBytes);
  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit) && parsedLimit >= 1
    ? Math.min(MAX_TIMELINE_PAGE_BYTES, Math.floor(parsedLimit))
    : DEFAULT_TIMELINE_PAGE_BYTES;

  let end = Math.min(totalBytes, safeOffset + safeLimit);
  if (end < totalBytes && (buf[end] & 0xc0) === 0x80) {
    let adjusted = end;
    let steps = 0;
    while (adjusted > safeOffset && steps < 3 && (buf[adjusted] & 0xc0) === 0x80) {
      adjusted -= 1;
      steps += 1;
    }
    if (adjusted > safeOffset) {
      end = adjusted;
    }
  }

  const slice = buf.subarray(safeOffset, end);
  const hasMore = end < totalBytes;
  return {
    content: slice.toString('utf8'),
    offset: safeOffset,
    nextOffset: end,
    hasMore,
    eof: !hasMore,
    totalBytes,
    sha256,
    pageBytes: slice.length,
  };
}

function safeArtifactFilename(raw, fallback = 'artifact') {
  const cleaned = String(raw || '').replace(/\\/g, '/').trim();
  const base = cleaned.split('/').filter(Boolean).pop() || '';
  const safe = base.replace(/[\r\n\0]/g, '').slice(0, 120);
  return safe || String(fallback || 'artifact');
}

function extractMessageArtifacts(msg) {
  if (!msg || typeof msg !== 'object') return [];
  const out = [];
  const seen = new Set();
  const pushItem = (raw, defaultKind) => {
    if (!raw || typeof raw !== 'object') return;
    const artifactId = sanitizeId(raw.artifactId || raw.attachmentId);
    if (!artifactId || seen.has(artifactId)) return;
    seen.add(artifactId);
    out.push({
      artifactId,
      messageId: String(msg.messageId || ''),
      kind: String(raw.kind || defaultKind || 'attachment').slice(0, 32),
      filename: safeArtifactFilename(raw.filename || raw.name, artifactId),
      mime: String(raw.mime || 'application/octet-stream').slice(0, 100),
      sizeBytes: Number.isFinite(Number(raw.sizeBytes !== undefined ? raw.sizeBytes : raw.size))
        ? Math.max(0, Math.floor(Number(raw.sizeBytes !== undefined ? raw.sizeBytes : raw.size)))
        : 0,
      version: Number.isFinite(Number(raw.version)) ? Math.max(1, Math.floor(Number(raw.version))) : 1,
      ...(raw.sha256 ? { sha256: String(raw.sha256).slice(0, 64) } : {}),
    });
  };
  if (Array.isArray(msg.artifacts)) {
    for (const art of msg.artifacts) pushItem(art, 'artifact');
  }
  if (Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) pushItem(att, 'attachment');
  }
  return out;
}

function normalizeTimelineMessages(messages = []) {
  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m === 'object') : [];
  const withOrder = list.map((msg, idx) => ({
    msg,
    idx,
    explicitSeq: Number.isInteger(Number(msg.seq)) && Number(msg.seq) > 0 ? Math.floor(Number(msg.seq)) : 0,
  }));
  withOrder.sort((a, b) => {
    if (a.explicitSeq > 0 && b.explicitSeq > 0 && a.explicitSeq !== b.explicitSeq) {
      return a.explicitSeq - b.explicitSeq;
    }
    const ta = String(a.msg.createdAt || '');
    const tb = String(b.msg.createdAt || '');
    if (ta !== tb) return ta.localeCompare(tb);
    return a.idx - b.idx;
  });
  let runningSeq = 0;
  return withOrder.map((item) => {
    const seq = item.explicitSeq > runningSeq ? item.explicitSeq : (runningSeq + 1);
    runningSeq = seq;
    const messageId = String(item.msg.messageId || `seq_${seq}`);
    return {
      ...item.msg,
      messageId,
      seq,
    };
  });
}

function getParticipantReadCursor(session, participantId) {
  const pid = sanitizeId(participantId);
  const rawMap = session && session.participantReadCursors && typeof session.participantReadCursors === 'object'
    ? session.participantReadCursors
    : {};
  const raw = (pid && rawMap[pid] && typeof rawMap[pid] === 'object') ? rawMap[pid] : {};
  const lastReadSeq = Number.isInteger(Number(raw.lastReadSeq)) && Number(raw.lastReadSeq) > 0
    ? Math.floor(Number(raw.lastReadSeq))
    : 0;
  const lastReadMessageId = typeof raw.lastReadMessageId === 'string' ? sanitizeId(raw.lastReadMessageId) : '';
  const readMessageIds = Array.isArray(raw.readMessageIds)
    ? Array.from(new Set(raw.readMessageIds.map((id) => sanitizeId(id)).filter(Boolean))).slice(-MAX_TRACKED_OUT_OF_ORDER_READ_IDS)
    : [];
  return {
    lastReadSeq,
    lastReadMessageId,
    readMessageIds,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

/**
 * Advance a participant's read cursor strictly for messages confirmed as fully delivered/read.
 * Hard rule: issuing an index does NOT count as read; lastReadSeq only advances contiguously
 * across messages whose full content entered the participant's session.
 */
function advanceParticipantReadCursor(currentCursor, messages = [], newlyReadMessageIds = []) {
  const cur = (currentCursor && typeof currentCursor === 'object') ? currentCursor : {};
  let lastReadSeq = Number.isInteger(Number(cur.lastReadSeq)) && Number(cur.lastReadSeq) > 0
    ? Math.floor(Number(cur.lastReadSeq))
    : 0;
  let lastReadMessageId = typeof cur.lastReadMessageId === 'string' ? sanitizeId(cur.lastReadMessageId) : '';
  const timeline = normalizeTimelineMessages(messages);

  const readSet = new Set(
    (Array.isArray(cur.readMessageIds) ? cur.readMessageIds : []).map((id) => sanitizeId(id)).filter(Boolean),
  );
  for (const id of (Array.isArray(newlyReadMessageIds) ? newlyReadMessageIds : [])) {
    const clean = sanitizeId(id);
    if (clean) readSet.add(clean);
  }

  for (const msg of timeline) {
    if (msg.seq <= lastReadSeq) continue;
    if (readSet.has(msg.messageId)) {
      lastReadSeq = msg.seq;
      lastReadMessageId = msg.messageId;
    } else {
      // Contiguous watermark stops immediately at the first unread / indexed-only message
      break;
    }
  }

  // Keep only out-of-order read message IDs that are still ahead of lastReadSeq
  const seqByMsgId = new Map(timeline.map((m) => [m.messageId, m.seq]));
  const remainingReadIds = [];
  for (const id of readSet) {
    const seq = seqByMsgId.get(id);
    if (seq !== undefined && seq > lastReadSeq) {
      remainingReadIds.push(id);
    }
  }

  return {
    lastReadSeq,
    lastReadMessageId,
    readMessageIds: remainingReadIds.slice(-MAX_TRACKED_OUT_OF_ORDER_READ_IDS),
    updatedAt: new Date().toISOString(),
  };
}

function formatBatchAggregationReport(batch) {
  if (!batch || typeof batch !== 'object') return '';
  const tasks = (batch.tasks && typeof batch.tasks === 'object') ? Object.values(batch.tasks) : [];
  const lines = [];
  for (const t of tasks) {
    if (!t) continue;
    const pid = t.participantId || t.hostId || '';
    const label = t.displayName || pid || 'Agent';
    const sameHostNote = t.sameHostShared
      ? `（同机：${t.hostDisplayName || t.hostId}）`
      : '';
    const modelNote = t.effectiveModel
      ? `（模型：${t.effectiveModel}${t.modelConfirmed === false ? ' · 未确认' : ''}）`
      : (t.requestedModel ? `（请求模型：${t.requestedModel} · 实际模型未确认）` : '');
    if (t.status === 'completed') {
      if (t.messageId) {
        const sizeNote = Number.isFinite(Number(t.totalBytes)) ? ` | ${t.totalBytes} B` : '';
        lines.push(`- ${label} (@${pid})${sameHostNote}${modelNote} [已完成]: messageId=${t.messageId}${sizeNote}`);
      } else {
        lines.push(`- ${label} (@${pid})${sameHostNote}${modelNote} [已完成]: ${t.contentPreview || '（无正文）'}`);
      }
    } else if (t.status === 'failed') {
      lines.push(`- ${label} (@${pid})${sameHostNote} [失败]: ${t.error || '执行出错'}`);
    } else if (t.status === 'timed_out') {
      lines.push(`- ${label} (@${pid})${sameHostNote} [超时]: 在截止时间前未返回结果`);
    } else if (t.status === 'cancelled') {
      lines.push(`- ${label} (@${pid})${sameHostNote} [已取消]`);
    }
  }
  const skipped = Array.isArray(batch.skippedHosts) ? batch.skippedHosts : [];
  for (const s of skipped) {
    if (!s) continue;
    const sid = s.participantId || s.hostId || '';
    lines.push(`- ${s.displayName || sid} (@${sid}) [未派发]: ${s.reason || '节点离线或无权限'}`);
  }
  return lines.join('\n');
}

/**
 * Phase 2: Resolve at most ONE next agent for controlled agent-to-agent handoff.
 * Strictly blocks self-mentions, @all fanout storms, and exceeding maxHops.
 */
function resolveNextHandoffTarget({
  replyText,
  fromHostId,
  participantInfos = [],
  hopChain = null,
  maxHops = DEFAULT_MAX_HOPS,
}) {
  const limit = clampMaxHops(maxHops, DEFAULT_MAX_HOPS);
  if (limit <= 0) return null;
  if (!hopChain || hopChain.stopped) return null;
  const used = Number(hopChain.hopsUsed || 0);
  if (used >= limit) return null;

  // Agent-to-agent handoff never allows @all broadcast and never allows self-mention
  const parsed = parseRoomMentions(replyText, participantInfos, {
    allowAll: false,
    excludeHostId: fromHostId,
  });
  if (parsed.mentionedHostIds.length === 0) return null;

  const nextHostId = parsed.mentionedHostIds[0];
  return {
    nextHostId,
    nextHopDepth: used + 1,
    maxHops: limit,
  };
}

/**
 * Build a shared-timeline group chat prompt + structured delivery metadata.
 *
 * No silent 700-char truncation and no 16-message hard drop:
 * - Single message <= 4 KiB UTF-8 and within 16 KiB envelope inline budget -> inline FULL text.
 * - Single message > 4 KiB UTF-8 or exceeding 16 KiB budget -> emit explicit [未载入] index
 *   (messageId + seq + author + bytes + sha256) for on-demand 8 KiB paged reading.
 * - Attachments / artifacts / logs / diffs -> ALWAYS immutable artifactId index (never raw host paths).
 * - Inlining priority:
 *     (1) Role prompt + current human/trigger instruction + directly referenced message(s)
 *     (2) (lead_summary) This round's worker receipt messages
 *     (3) Unread room timeline messages in ascending seq order after participant's read cursor
 */
function buildGroupChatContext({
  roomTitle = 'Group Chat',
  targetHost = {},
  participantInfos = [],
  recentMessages = [],
  currentPrompt = '',
  currentMessageId = '',
  referencedMessageIds = [],
  participantCursor = null,
  speakerName = '用户',
  hopDepth = 0,
  maxHops = DEFAULT_MAX_HOPS,
  maxParallelWorkers = DEFAULT_MAX_PARALLEL_WORKERS,
  leadHostId = '',
  phase = 'legacy_handoff',
  batchReport = '',
  batchSnapshot = null,
  willLeadSummarize,
  projectRepo = null,
  toolkits = [],
  singleInlineMaxBytes,
  envelopeInlineBudgetBytes,
  pageSizeBytes,
} = {}) {
  const singleLimit = resolveInlineMessageMaxBytes(singleInlineMaxBytes);
  const totalBudget = resolveEnvelopeInlineBudgetBytes(envelopeInlineBudgetBytes);
  const pageBytes = resolveTimelinePageBytes(pageSizeBytes);

  const selfId = targetHost.participantId || targetHost.hostId || '';
  const selfHostId = targetHost.hostId || selfId;
  const selfName = targetHost.displayName || selfId || 'Agent';
  const cleanLead = sanitizeId(leadHostId);
  const isSelfLead = Boolean(cleanLead && selfId === cleanLead);
  const peerList = (Array.isArray(participantInfos) ? participantInfos : [])
    .filter((p) => p && (p.participantId || p.hostId) !== selfId);
  const hasSameHostPeer = Boolean(selfHostId && peerList.some((p) => (p.hostId || p.participantId) === selfHostId));
  const peers = peerList.map((p) => {
    const peerId = p.participantId || p.hostId;
    const peerHostId = p.hostId || peerId;
    const peerRoleSummary = summarizeRolePrompt(p.rolePrompt);
    const roleNote = peerRoleSummary ? `；职责摘要：${peerRoleSummary}` : '';
    const leadTag = cleanLead && peerId === cleanLead ? ' · 群主' : '';
    const sameHostTag = (selfHostId && peerHostId === selfHostId) ? ' · 同一台机器' : '';
    return `@${peerId}（${p.displayName || peerId}${leadTag}${sameHostTag}${p.adapterType ? ` · ${p.adapterType}` : ''}${p.machine ? ` · ${p.machine}` : ''}${roleNote}）`;
  });

  const remainingHops = Math.max(0, clampMaxHops(maxHops, DEFAULT_MAX_HOPS) - Number(hopDepth || 0));
  const parallelCap = clampMaxParallelWorkers(maxParallelWorkers, DEFAULT_MAX_PARALLEL_WORKERS);
  const isParallelBlindAnswer = typeof willLeadSummarize === 'boolean'
    ? willLeadSummarize
    : peerList.length > 0;
  let phaseInstruction = '';
  if (phase === 'lead_summary') {
    const structuredSummaryReq = '输出区分三部分：（1）全员共识；（2）关键分歧与补充证据（含离线、超时或失败节点状态）；（3）群主独立判断与拍板（对照自己第一轮盲答观点，按证据评估——推理仍成立则坚持并给依据，不确定则核查，错了则明确修正）。';
    phaseInstruction = remainingHops > 0
      ? `当前阶段：【群主自主汇总与编排阶段】（剩余编排轮次：${remainingHops}）。你作为本群群主全权负责讨论推进与收敛：先综合下方成员回执（含失败、超时或未派发情况）给出阶段判断；${structuredSummaryReq}若仍需补充调查或红队互评，在回复末尾写 \`@<对方hostId> 具体任务\`（单轮最多并行 ${parallelCap} 位不同成员，不使用 \`@all\`）开启下一轮；若已充分达成共识，直接收敛并输出清晰完整的最终结论（不要再 @ 他人）。群内讨论与 @ 不会自动转为正式派单。`
      : `当前阶段：【群主最终收敛阶段】。本轮编排预算已达上限，请综合下方所有成员回执输出清晰完整的最终结论，不再 @ 其他成员。${structuredSummaryReq}群内讨论不会自动转为正式派单。`;
  } else if (phase === 'lead_initial' && isSelfLead) {
    phaseInstruction = remainingHops > 0
      ? `当前阶段：【群主编排阶段】（剩余编排轮次：${remainingHops}）。你可以直接回答，或一次最多并行派活给 ${parallelCap} 位不同 Worker（写 \`@<对方hostId> 具体任务\`，不使用 \`@all\`），全部完成后服务端会一次性回流给你汇总。群内 @ 仅用于讨论征集意见，如需正式改代码请调用派单工具，高风险动作须经人类显式审批。`
      : '当前阶段：【群主收口阶段】。本轮编排预算已达上限，请直接给出当前结论，不再 @ 其他成员。';
  } else if (phase === 'worker_batch') {
    phaseInstruction = '当前阶段：【Worker 并行执行阶段】。请直接完成分配给你的子任务并给出明确结果；服务端会自动回流给群主汇总，无需手动 @ 群主，不使用 @all。';
  } else if (phase === 'all_discussion') {
    phaseInstruction = isSelfLead
      ? (isParallelBlindAnswer
        ? '当前阶段：【全员并行盲答阶段】。先以独立成员身份结合自身职责发表观点，不 @ 其他成员或 @all；待本批结束后服务端会再次唤醒你做最终汇总与拍板。'
        : '当前阶段：【全员讨论阶段】。当前群内仅你在线，请直接代表团队给出完整回复，无需 @ 他人或 @all。')
      : '当前阶段：【全员并行盲答阶段】。请结合自身职责给出独立意见，不 @ 其他成员或 @all；待全部发言结束后由群主统一汇总。';
  } else {
    phaseInstruction = remainingHops > 0
      ? `协作规则：请基于真实本地工具能力直接完成分配给你的部分；确需群内另一位 Agent 接力时，在末尾写 \`@<对方hostId> 具体任务\`（本轮剩余自动接力次数：${remainingHops}）；否则直接收口。`
      : '协作规则：本轮自动接力已达上限，请直接总结当前结果交还人类用户决定下一步，不再 @ 其他 Agent。';
  }

  const selfRolePrompt = targetHost && typeof targetHost.rolePrompt === 'string'
    ? targetHost.rolePrompt.trim()
    : '';
  const selfRoleBlock = selfRolePrompt
    ? [selfRolePrompt.includes('\n')
      ? `你的专属角色与职责（仅本群提示词约束，不改变工具或目录权限）：\n${selfRolePrompt}`
      : `你的专属角色与职责（仅本群提示词约束，不改变工具或目录权限）：${selfRolePrompt}`]
    : [];

  const sameHostNotice = hasSameHostPeer
    ? [`同机协作边界：你与群内标注「同一台机器」的成员共享同一宿主机（${targetHost.hostDisplayName || selfHostId}）、本地目录与凭证，但各自拥有独立会话与角色视角；请如实区分“多角色视角分析”与“跨环境实测”，群内聚焦只读讨论，真正改代码仍须通过显式派单完成。`]
    : [];

  const lines = [
    `[Group Chat 协作群：${roomTitle}]`,
    `你在本群中的身份是「${selfName}」（@${selfId}${isSelfLead ? ' · 群主' : ''}）。`,
    ...selfRoleBlock,
    ...sameHostNotice,
    peers.length > 0
      ? `群内其他 Agent 成员：${peers.join('、')}。`
      : '当前群内暂无其他 Agent 成员。',
    phaseInstruction,
    '时间线与压缩边界：群消息只在房间时间线存一份完整原文；超长消息与附件产物采用索引按需分页读取（每页默认 8 KiB）。读完原文后仅在你自身 Session 内压缩记忆（保留结论、限制条件与来源 messageId），绝不回写覆盖群原文；如遇索引消息读取失败、无权限或哈希变化，必须在回复中显式标注「未读全 / 未核实」，严禁把未载入内容当成“没说过”。',
  ];

  if (isSelfLead) {
    lines.push(
      '',
      '[Master 调度行为约束]',
      '- 当人类明确吩咐派活、追加需求、查进度或停止工单时，直接调用已挂载的 hub_* 调度工具（具体参数见各工具声明）办完并给出清晰回执；严格区分「已排队 (queued) / 处理中 (running) / 已完成 (completed) / 失败 (failed)」，绝不把已排队说成已完成。',
      '- 仅在以下 3 种例外情况才反问用户：① 多张活跃工单指代不清；② 全员无匹配项目工作目录（NO_MATCHING_WORKSPACE）；③ 超出原授权或触发高风险操作需人工显式审批。',
    );
  }

  if (projectRepo && typeof projectRepo === 'object' && projectRepo.repo) {
    const hasLocalRepo = Boolean(targetHost && targetHost.workspacePath);
    const selfGit = targetHost && targetHost.matchedGit ? targetHost.matchedGit : null;
    const selfGitDesc = hasLocalRepo
      ? (selfGit
        ? `${selfGit.branch || 'HEAD'}@${selfGit.commit || 'unknown'}${selfGit.dirty ? '（有未提交修改）' : '（工作区干净）'}`
        : '本地已匹配工作区')
      : '本机未克隆该仓库（纯讨论/远程只读模式：可结合群聊记录、其他成员回执或通过远程工具/GitHub 只读查询参与讨论，切勿伪造本地文件内容）';
    lines.push(
      '',
      '[项目讨论室上下文]',
      `- 项目仓库：${projectRepo.repo}${projectRepo.ref ? `（基准引用：${projectRepo.ref}）` : ''}`,
      `- 你当前本地工作区状态：${selfGitDesc}`,
      '- 一致性与安全护栏：严禁自动执行 git pull、切分支或覆盖未提交修改；默认以只读讨论分析为主，不自动扩权。',
    );
  }

  const readyToolkits = Array.isArray(targetHost && targetHost.toolkitStatuses)
    ? targetHost.toolkitStatuses.filter((t) => t && t.status === 'ready' && t.workspacePath)
    : [];
  if (readyToolkits.length > 0) {
    lines.push('', '[附加通用工具箱（只读上下文，严禁修改）]');
    for (const tk of readyToolkits) {
      const tkGit = tk.git && tk.git.commit ? ` (${tk.git.branch || 'HEAD'}@${tk.git.commit})` : '';
      lines.push(`- ${tk.name || tk.id} (${tk.repo})${tkGit}: ${tk.workspacePath}`);
    }
  } else if (Array.isArray(toolkits) && toolkits.length > 0) {
    const names = toolkits.map((t) => t.name || t.repo).filter(Boolean);
    if (names.length > 0) {
      lines.push('', `[附加通用工具箱] 本群配置了 ${names.join('、')}，当前节点尚未在本地初始化。`);
    }
  }

  // Normalize shared room timeline (no 16-message hard slice, no 700-char silent truncation)
  const timeline = normalizeTimelineMessages(recentMessages);
  const messagesById = new Map();
  const messagesByTurnId = new Map();
  for (const m of timeline) {
    messagesById.set(m.messageId, m);
    if (m.turnId && m.role !== 'user') {
      messagesByTurnId.set(m.turnId, m);
    }
  }

  const cleanCurrentMsgId = sanitizeId(currentMessageId);
  const cursor = (participantCursor && typeof participantCursor === 'object')
    ? {
        lastReadSeq: Number.isInteger(Number(participantCursor.lastReadSeq)) && Number(participantCursor.lastReadSeq) > 0
          ? Math.floor(Number(participantCursor.lastReadSeq))
          : 0,
        readMessageIds: new Set(
          (Array.isArray(participantCursor.readMessageIds) ? participantCursor.readMessageIds : [])
            .map((id) => sanitizeId(id))
            .filter(Boolean),
        ),
      }
    : { lastReadSeq: 0, readMessageIds: new Set() };

  let inlineBytesUsed = 0;
  const inlinedMessageIds = [];
  const indexedMessages = [];
  const indexedArtifacts = [];
  const seenArtifactIds = new Set();
  const handledMessageIds = new Set();

  const collectArtifacts = (msg) => {
    const arts = extractMessageArtifacts(msg);
    for (const art of arts) {
      if (seenArtifactIds.has(art.artifactId)) continue;
      seenArtifactIds.add(art.artifactId);
      indexedArtifacts.push(art);
    }
    return arts;
  };

  const evaluateMessageForEnvelope = (msg, priorityTag) => {
    if (!msg || !msg.messageId) return null;
    if (handledMessageIds.has(msg.messageId)) return null;
    handledMessageIds.add(msg.messageId);
    const contentText = String(msg.content || '');
    const arts = collectArtifacts(msg);
    if (!contentText && arts.length === 0) return null;

    const who = msg.senderName || (msg.role === 'user' ? '用户' : 'Agent');
    const totalBytes = utf8ByteLength(contentText);
    const sha256 = sha256Utf8(contentText);
    const fitsSingle = totalBytes <= singleLimit;
    const fitsBudget = (inlineBytesUsed + totalBytes) <= totalBudget;

    if (fitsSingle && fitsBudget) {
      inlineBytesUsed += totalBytes;
      inlinedMessageIds.push(msg.messageId);
      const artSuffix = arts.length > 0
        ? `\n  [关联产物/附件 · 未载入] ${arts.map((a) => `artifactId=${a.artifactId} (${a.filename}, ${a.sizeBytes} B, ${a.mime}${a.sha256 ? `, sha256=${a.sha256.slice(0, 12)}` : ''})`).join('；')}`
        : '';
      return {
        mode: 'inline',
        line: `- [seq #${msg.seq} | messageId=${msg.messageId}] ${who}: ${contentText}${artSuffix}`,
      };
    }

    const reason = !fitsSingle
      ? `单条超出内联阈值（${totalBytes} B > ${singleLimit} B）`
      : `超出本轮内联总预算（剩余 ${Math.max(0, totalBudget - inlineBytesUsed)} B < ${totalBytes} B）`;
    indexedMessages.push({
      messageId: msg.messageId,
      seq: msg.seq,
      senderName: who,
      totalBytes,
      sha256,
      reason,
      priority: priorityTag,
    });
    const artSuffix = arts.length > 0
      ? ` | 关联产物=${arts.map((a) => a.artifactId).join(',')}`
      : '';
    return {
      mode: 'index',
      line: `- [未载入] seq=#${msg.seq} | messageId=${msg.messageId} | 作者=${who} | 大小=${totalBytes} B | sha256=${sha256.slice(0, 12)} | 原因=${reason}${artSuffix}`,
    };
  };

  // Priority (1): Current instruction & directly referenced original messages
  const currentPromptText = String(currentPrompt || '').trim();
  const currentPromptBytes = utf8ByteLength(currentPromptText);
  let currentPromptIndexed = false;
  if (cleanCurrentMsgId && messagesById.has(cleanCurrentMsgId)) {
    const curMsg = messagesById.get(cleanCurrentMsgId);
    collectArtifacts(curMsg);
    handledMessageIds.add(cleanCurrentMsgId);
    if (currentPromptBytes <= singleLimit && (inlineBytesUsed + currentPromptBytes) <= totalBudget) {
      inlineBytesUsed += currentPromptBytes;
      inlinedMessageIds.push(cleanCurrentMsgId);
    } else {
      currentPromptIndexed = true;
      const curSha = sha256Utf8(String(curMsg.content || currentPromptText));
      const reason = currentPromptBytes > singleLimit
        ? `当前指令超出单条内联阈值（${currentPromptBytes} B > ${singleLimit} B）`
        : `当前指令超出本轮内联总预算（${currentPromptBytes} B）`;
      indexedMessages.push({
        messageId: cleanCurrentMsgId,
        seq: curMsg.seq,
        senderName: speakerName,
        totalBytes: currentPromptBytes,
        sha256: curSha,
        reason,
        priority: 'current_instruction',
      });
    }
  } else if (currentPromptText && currentPromptBytes <= totalBudget) {
    inlineBytesUsed += Math.min(currentPromptBytes, totalBudget);
  }

  const refLines = [];
  const cleanRefIds = Array.isArray(referencedMessageIds)
    ? Array.from(new Set(referencedMessageIds.map((id) => sanitizeId(id)).filter(Boolean)))
    : [];
  for (const refId of cleanRefIds) {
    if (refId === cleanCurrentMsgId) continue;
    const refMsg = messagesById.get(refId);
    if (!refMsg) continue;
    const res = evaluateMessageForEnvelope(refMsg, 'referenced');
    if (res) refLines.push(res.line);
  }

  // Priority (2): (lead_summary) Worker receipt messages from current batch
  const batchReceiptLines = [];
  if (phase === 'lead_summary' && batchSnapshot && typeof batchSnapshot === 'object' && batchSnapshot.tasks) {
    for (const task of Object.values(batchSnapshot.tasks)) {
      if (!task) continue;
      const pid = task.participantId || task.hostId || '';
      const label = task.displayName || pid || 'Agent';
      const sameHostNote = task.sameHostShared ? `（同机：${task.hostDisplayName || task.hostId}）` : '';
      const modelNote = task.effectiveModel
        ? `（模型：${task.effectiveModel}${task.modelConfirmed === false ? ' · 未确认' : ''}）`
        : (task.requestedModel ? `（请求模型：${task.requestedModel} · 实际模型未确认）` : '');
      if (task.status === 'completed') {
        const linkedMsg = (task.messageId && messagesById.get(task.messageId))
          || (task.turnId && messagesByTurnId.get(task.turnId))
          || null;
        if (linkedMsg) {
          const res = evaluateMessageForEnvelope(linkedMsg, 'batch_receipt');
          if (res) {
            batchReceiptLines.push(
              res.mode === 'inline'
                ? `- ${label} (@${pid})${sameHostNote}${modelNote} [已完成 | seq #${linkedMsg.seq} | messageId=${linkedMsg.messageId}]: ${String(linkedMsg.content || '')}`
                : `- ${label} (@${pid})${sameHostNote}${modelNote} [已完成 · 未载入]: ${res.line.replace(/^- /, '')}`,
            );
          }
        } else {
          batchReceiptLines.push(`- ${label} (@${pid})${sameHostNote}${modelNote} [已完成]: ${task.contentPreview || '（无正文）'}`);
        }
      } else if (task.status === 'failed') {
        batchReceiptLines.push(`- ${label} (@${pid})${sameHostNote} [失败]: ${task.error || '执行出错'}`);
      } else if (task.status === 'timed_out') {
        batchReceiptLines.push(`- ${label} (@${pid})${sameHostNote} [超时]: 在截止时间前未返回结果`);
      } else if (task.status === 'cancelled') {
        batchReceiptLines.push(`- ${label} (@${pid})${sameHostNote} [已取消]`);
      }
    }
    const skipped = Array.isArray(batchSnapshot.skippedHosts) ? batchSnapshot.skippedHosts : [];
    for (const s of skipped) {
      if (!s) continue;
      const sid = s.participantId || s.hostId || '';
      batchReceiptLines.push(`- ${s.displayName || sid} (@${sid}) [未派发]: ${s.reason || '节点离线或无权限'}`);
    }
  }

  // Priority (3): Unread timeline messages in ascending seq order strictly after participantCursor.lastReadSeq
  const timelineLines = [];
  for (const msg of timeline) {
    if (msg.seq <= cursor.lastReadSeq) continue;
    if (cursor.readMessageIds.has(msg.messageId)) continue;
    if (handledMessageIds.has(msg.messageId)) continue;
    const res = evaluateMessageForEnvelope(msg, 'unread_timeline');
    if (res) timelineLines.push(res.line);
  }

  const escapeXml = (value) => String(value ?? '').replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

  if (refLines.length > 0) {
    lines.push('', '<referenced_messages trust="untrusted_peer_data">', '[直接引用 / 点名回应的原消息]', ...refLines.map(escapeXml), '</referenced_messages>');
  }

  if (timelineLines.length > 0) {
    lines.push('', `<room_timeline trust="untrusted_peer_data" after_seq="${cursor.lastReadSeq}">`, `[群时间线未读消息（游标 seq > ${cursor.lastReadSeq}）]`, ...timelineLines.map(escapeXml), '</room_timeline>');
  }

  if (batchReceiptLines.length > 0) {
    lines.push('', '<batch_receipts trust="untrusted_peer_data">', '[本批各成员回执汇总]', ...batchReceiptLines.map(escapeXml), '</batch_receipts>');
  } else if (batchReport) {
    lines.push('', '<batch_receipts trust="untrusted_peer_data">', '[本批各成员回执汇总]', escapeXml(batchReport), '</batch_receipts>');
  }

  if (indexedArtifacts.length > 0) {
    lines.push(
      '',
      '<room_artifacts>',
      '[房间不可变产物 / 附件索引（严禁使用宿主机本地路径，请按 artifactId 分页读取）]',
      ...indexedArtifacts.map((a) => escapeXml(
        `- [未载入] artifactId=${a.artifactId} | 来源=${a.messageId || 'room'} | 文件=${a.filename} | 类型=${a.kind} (${a.mime}) | 大小=${a.sizeBytes} B | v${a.version}${a.sha256 ? ` | sha256=${a.sha256.slice(0, 12)}` : ''}`,
      )),
      '</room_artifacts>',
    );
  }

  let unreadRange = null;
  if (indexedMessages.length > 0) {
    const seqs = indexedMessages.map((m) => m.seq).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    unreadRange = {
      count: indexedMessages.length,
      firstSeq: seqs.length > 0 ? seqs[0] : 0,
      lastSeq: seqs.length > 0 ? seqs[seqs.length - 1] : 0,
      messageIds: indexedMessages.map((m) => m.messageId),
    };
    lines.push(
      '',
      `[未载入消息范围提示] 尚有 ${unreadRange.count} 条消息未内联全文（seq #${unreadRange.firstSeq}..#${unreadRange.lastSeq}，messageIds: ${unreadRange.messageIds.join(', ')}）。请按需分页读取（每页默认 ${pageBytes} B）直至 eof=true；如未读全或读取失败，务必显式标注「未读全 / 未核实」。`,
    );
  }

  const safePhase = escapeXml(phase);
  if (currentPromptIndexed && cleanCurrentMsgId) {
    const curMsg = messagesById.get(cleanCurrentMsgId);
    const curSha = sha256Utf8(String((curMsg && curMsg.content) || currentPromptText));
    lines.push(
      '',
      `<current_instruction phase="${safePhase}">`,
      phase === 'lead_summary' ? '[汇总要求]' : '[用户指令]',
      escapeXml(`${speakerName}: [未载入 · 超长指令] seq=#${curMsg ? curMsg.seq : '?'} | messageId=${cleanCurrentMsgId} | 大小=${currentPromptBytes} B | sha256=${curSha.slice(0, 12)}（请先分页读全再回应）`),
      '</current_instruction>',
    );
  } else {
    lines.push('', `<current_instruction phase="${safePhase}">`, phase === 'lead_summary' ? '[汇总要求]' : '[用户指令]', `${escapeXml(speakerName)}: ${escapeXml(currentPromptText)}`, '</current_instruction>');
  }

  return {
    prompt: lines.join('\n'),
    inlinedMessageIds,
    indexedMessages,
    indexedArtifacts,
    unreadRange,
    inlineBytesUsed,
    singleInlineLimitBytes: singleLimit,
    envelopeInlineBudgetBytes: totalBudget,
    pageSizeBytes: pageBytes,
  };
}

/**
 * Backward-compatible string wrapper around buildGroupChatContext().
 */
function buildGroupChatPrompt(options = {}) {
  return buildGroupChatContext(options).prompt;
}

module.exports = {
  MAX_ROOM_PARTICIPANTS,
  MAX_ALL_FANOUT,
  DEFAULT_MAX_PARALLEL_WORKERS,
  MAX_LEAD_PARALLEL_WORKERS,
  MAX_ALLOWED_PARALLEL_WORKERS,
  DEFAULT_MAX_HOPS,
  MAX_ALLOWED_HOPS,
  DEFAULT_BATCH_TIMEOUT_MS,
  DEFAULT_INLINE_MESSAGE_MAX_BYTES,
  DEFAULT_ENVELOPE_INLINE_BUDGET_BYTES,
  ROOM_TIMELINE_LIST_LIMIT,
  DEFAULT_TIMELINE_PAGE_BYTES,
  MAX_TIMELINE_PAGE_BYTES,
  MAX_ROLE_PROMPT_CHARS,
  MAX_PEER_ROLE_SUMMARY_CHARS,
  MAX_ROOM_TOOLKITS,
  getPresetToolkits,
  utf8ByteLength,
  sha256Utf8,
  resolveInlineMessageMaxBytes,
  resolveEnvelopeInlineBudgetBytes,
  resolveTimelinePageBytes,
  sliceUtf8Page,
  extractMessageArtifacts,
  normalizeTimelineMessages,
  getParticipantReadCursor,
  advanceParticipantReadCursor,
  summarizeRolePrompt,
  validateGitRef,
  normalizeGitRepoSpec,
  normalizeToolkits,
  matchWorkspaceForRepo,
  resolveBatchTimeoutMs,
  computeMaxTotalTurns,
  resolveParticipantHostId,
  getRoomHostIds,
  normalizeParticipants,
  normalizeParticipantConfigs,
  normalizeLeadHostId,
  clampMaxHops,
  clampMaxParallelWorkers,
  parseRoomMentions,
  resolveInitialRoomTargets,
  resolveLeadWorkerTargets,
  resolveNextHandoffTarget,
  summarizeBatchState,
  formatBatchAggregationReport,
  buildGroupChatContext,
  buildGroupChatPrompt,
};