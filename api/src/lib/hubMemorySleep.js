'use strict';

const crypto = require('node:crypto');
const {
  MEMORY_ID,
  buildMemoryWrite,
  containsCredential,
  memoryError,
  memoryScope,
  memoryStatus,
  normalizeScope,
} = require('./hubMemory');

const DEFAULT_SIMILARITY_MERGE_THRESHOLD = 0.92;
const DEFAULT_BORDERLINE_LOW = 0.65;
const MAX_SUGGESTED_TITLE_CHARS = 80;
const MAX_SUGGESTED_CONTENT_CHARS = 400;
// Azure Table Storage transactions cap at 100 operations; _mutateMemoryPartition prepends 1 partition guard action.
const MAX_SLEEP_TX_WRITES = 99;

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const NON_CJK_ALNUM_RE = /[\p{L}\p{N}]+/gu;

function normalizeMemoryText(text) {
  return String(text || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function addToken(freq, token) {
  freq.set(token, (freq.get(token) || 0) + 1);
}

function extractNgramVector(text) {
  const normalized = normalizeMemoryText(text);
  const freq = new Map();
  if (!normalized) return freq;

  // Extract CJK runs and emit overlapping bigrams (unigram for length-1 runs).
  const cjkMatches = normalized.match(CJK_RUN_RE) || [];
  for (const run of cjkMatches) {
    const chars = [...run];
    if (chars.length === 1) {
      addToken(freq, `cjk:${chars[0]}`);
    } else {
      for (let i = 0; i <= chars.length - 2; i += 1) {
        addToken(freq, `cjk:${chars[i]}${chars[i + 1]}`);
      }
    }
  }

  // Extract Latin/alphanumeric stream (with CJK replaced by spaces) and emit trigrams.
  const withoutCjk = normalized.replace(CJK_RUN_RE, ' ');
  const latinWords = withoutCjk.match(NON_CJK_ALNUM_RE) || [];
  if (latinWords.length > 0) {
    const stream = latinWords.join(' ');
    const chars = [...stream];
    if (chars.length < 3) {
      addToken(freq, `lat:${stream}`);
    } else {
      for (let i = 0; i <= chars.length - 3; i += 1) {
        addToken(freq, `lat:${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
      }
    }
  }

  // Fallback for symbol-only non-empty strings so identical strings still compare accurately.
  if (freq.size === 0) {
    const chars = [...normalized];
    if (chars.length < 3) {
      addToken(freq, `raw:${normalized}`);
    } else {
      for (let i = 0; i <= chars.length - 3; i += 1) {
        addToken(freq, `raw:${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
      }
    }
  }

  return freq;
}

function vectorCosine(vecA, vecB) {
  if (!vecA?.size || !vecB?.size) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [token, countA] of vecA) {
    normA += countA * countA;
    const countB = vecB.get(token);
    if (countB) dot += countA * countB;
  }
  for (const countB of vecB.values()) {
    normB += countB * countB;
  }
  if (normA === 0 || normB === 0) return 0;
  if (dot === normA && normA === normB) return 1;
  const raw = dot / Math.sqrt(normA * normB);
  return Math.min(1, Math.max(0, raw));
}

function cosineSimilarity(textA, textB) {
  return vectorCosine(extractNgramVector(textA), extractNgramVector(textB));
}

function roundSimilarity(value) {
  return Number(value.toFixed(4));
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
  if (typeof value !== 'string' || !value.trim()) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareSurvivorRank(a, b) {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;

  const ownerDiff = Number(b.source === 'owner_explicit') - Number(a.source === 'owner_explicit');
  if (ownerDiff !== 0) return ownerDiff;

  const tsA = parseTimestampMs(a.updatedAt ?? a.createdAt);
  const tsB = parseTimestampMs(b.updatedAt ?? b.createdAt);
  if (tsA !== tsB) return tsB - tsA;

  const updatedCmp = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  if (updatedCmp !== 0) return updatedCmp;

  const idA = String(a.id || '');
  const idB = String(b.id || '');
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function isExpiringEntry(entry) {
  return entry?.memoryKind === 'fact' || (entry?.expiresAt !== undefined && entry?.expiresAt !== null);
}

function canArchiveIntoSurvivor(candidateEntry, survivorEntry) {
  if (candidateEntry?.pinned) return false;
  // A durable non-expiring memory must never be archived in favor of a volatile expiring entry.
  if (!isExpiringEntry(candidateEntry) && isExpiringEntry(survivorEntry)) return false;
  return true;
}

function compareConsolidationOrder(a, b) {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;

  const expiryDiff = Number(isExpiringEntry(a)) - Number(isExpiringEntry(b));
  if (expiryDiff !== 0) return expiryDiff;

  return compareSurvivorRank(a, b);
}

function resolveItemScope(entry) {
  const canonical = memoryScope(entry);
  if (canonical) return canonical;
  if (typeof entry?.scope === 'string' && entry.scope.trim()) return entry.scope.trim();
  return 'global';
}

function isExpiredEntry(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.memoryStatus === 'expired') return true;
  if (entry.expiresAt !== undefined && entry.expiresAt !== null) {
    const expiryMs = parseTimestampMs(entry.expiresAt);
    if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return true;
  }
  return memoryStatus(entry, nowMs) === 'expired';
}

function clipChars(text, maxChars) {
  const chars = [...String(text || '').trim()];
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function buildDeterministicSynthesis(members) {
  const primary = members[0];
  const suggestedTitle = clipChars(primary?.title || 'Merged memory', MAX_SUGGESTED_TITLE_CHARS);
  const seen = new Set();
  const segments = [];
  let cjkCount = 0;
  let latinCount = 0;

  for (const item of members) {
    const content = String(item.content || '').trim();
    if (!content) continue;
    for (const part of content.split(/(?<=[。！？.!?\n])|[\r\n]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = normalizeMemoryText(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      segments.push(trimmed);
      cjkCount += (trimmed.match(CJK_RUN_RE) || []).join('').length;
      latinCount += (trimmed.match(NON_CJK_ALNUM_RE) || []).join('').length;
    }
  }

  const joiner = cjkCount > latinCount ? '；' : '; ';
  const merged = segments.length > 0 ? segments.join(joiner) : String(primary?.content || '').trim();
  const suggestedContent = clipChars(merged, MAX_SUGGESTED_CONTENT_CHARS);
  return { suggestedTitle, suggestedContent };
}

function validateSleepOptions(options = {}) {
  const {
    nowMs = Date.now(),
    similarityMergeThreshold = DEFAULT_SIMILARITY_MERGE_THRESHOLD,
    borderlineLow = DEFAULT_BORDERLINE_LOW,
    dedupAcrossScopes = false,
    scopeFilter = null,
    llmSynthesizer = null,
  } = options;

  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw memoryError(400, 'INVALID_MEMORY', 'nowMs must be a finite number.');
  }
  if (typeof similarityMergeThreshold !== 'number' || !Number.isFinite(similarityMergeThreshold)
    || similarityMergeThreshold <= 0 || similarityMergeThreshold > 1) {
    throw memoryError(400, 'INVALID_MEMORY', 'similarityMergeThreshold must be in (0, 1].');
  }
  if (typeof borderlineLow !== 'number' || !Number.isFinite(borderlineLow)
    || borderlineLow <= 0 || borderlineLow >= similarityMergeThreshold) {
    throw memoryError(400, 'INVALID_MEMORY', 'borderlineLow must be in (0, similarityMergeThreshold).');
  }
  if (typeof dedupAcrossScopes !== 'boolean') {
    throw memoryError(400, 'INVALID_MEMORY', 'dedupAcrossScopes must be a boolean.');
  }

  let acceptsScope = () => true;
  if (typeof scopeFilter === 'function') {
    acceptsScope = scopeFilter;
  } else if (typeof scopeFilter === 'string' && scopeFilter.trim()) {
    const normalized = normalizeScope(scopeFilter.trim());
    if (!normalized) throw memoryError(400, 'INVALID_MEMORY', 'Invalid scope filter.');
    acceptsScope = (scope) => scope === normalized;
  }

  return {
    nowMs,
    similarityMergeThreshold,
    borderlineLow,
    dedupAcrossScopes,
    acceptsScope,
    llmSynthesizer: typeof llmSynthesizer === 'function' ? llmSynthesizer : null,
  };
}

function previewSleepCycle(items, options = {}) {
  if (!Array.isArray(items)) {
    throw memoryError(400, 'INVALID_MEMORY', 'Memory items must be an array.');
  }
  const {
    nowMs,
    similarityMergeThreshold,
    borderlineLow,
    dedupAcrossScopes,
    acceptsScope,
    llmSynthesizer,
  } = validateSleepOptions(options);

  const candidates = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.id !== 'string' || !entry.id.trim()) continue;
    if (entry.active === false || entry.supersededBy) continue;
    if (typeof entry.content !== 'string' || !entry.content.trim()) continue;
    const scope = resolveItemScope(entry);
    if (!acceptsScope(scope)) continue;
    candidates.push({ entry, scope });
  }

  const archiveProposed = [];
  let expiredCount = 0;
  let exactDuplicateCount = 0;
  let nearDuplicateCount = 0;

  // Layer 1a: Expired temporary memories (0 LLM cost).
  const activeAfterExpiry = [];
  for (const candidate of candidates) {
    if (isExpiredEntry(candidate.entry, nowMs)) {
      // Never auto-archive pinned memories during sleep consolidation.
      if (!candidate.entry.pinned) {
        archiveProposed.push({
          id: candidate.entry.id,
          title: String(candidate.entry.title || ''),
          scope: candidate.scope,
          reason: 'expired_ttl',
        });
        expiredCount += 1;
      }
      continue;
    }
    activeAfterExpiry.push(candidate);
  }

  // Layer 1b: Exact normalized content duplicates (0 LLM cost).
  const exactGroups = new Map();
  for (const candidate of activeAfterExpiry) {
    const normContent = normalizeMemoryText(candidate.entry.content);
    const key = dedupAcrossScopes ? normContent : `${candidate.scope}\0${normContent}`;
    if (!exactGroups.has(key)) exactGroups.set(key, []);
    exactGroups.get(key).push(candidate);
  }

  const layer1Survivors = [];
  for (const group of exactGroups.values()) {
    group.sort((a, b) => compareConsolidationOrder(a.entry, b.entry));
    const keptInGroup = [];
    for (const candidate of group) {
      const survivor = keptInGroup.find((kept) => canArchiveIntoSurvivor(candidate.entry, kept.entry));
      if (survivor) {
        archiveProposed.push({
          id: candidate.entry.id,
          title: String(candidate.entry.title || ''),
          scope: candidate.scope,
          reason: 'exact_duplicate',
          mergedInto: survivor.entry.id,
        });
        exactDuplicateCount += 1;
      } else {
        keptInGroup.push(candidate);
        layer1Survivors.push(candidate);
      }
    }
  }

  // Group Layer 1 survivors by scope for Layer 2 and Layer 3.
  const byScope = new Map();
  for (const candidate of layer1Survivors) {
    if (!byScope.has(candidate.scope)) byScope.set(candidate.scope, []);
    byScope.get(candidate.scope).push(candidate);
  }

  const synthesisProposed = [];
  const sortedScopes = [...byScope.keys()].sort();

  for (const scope of sortedScopes) {
    const scoped = byScope.get(scope);
    scoped.sort((a, b) => compareConsolidationOrder(a.entry, b.entry));

    // Precompute n-gram vectors once per scope for O(1) dot products.
    const vectors = new Map(scoped.map((item) => [item.entry.id, extractNgramVector(item.entry.content)]));
    const pairSim = (a, b) => vectorCosine(vectors.get(a.entry.id), vectors.get(b.entry.id));

    // Layer 2: Self-similarity near-duplicate clustering (0 LLM cost).
    // Rank-ordered star clustering prevents transitive drift and protects pinned and durable entries.
    const layer2Survivors = [];
    for (const candidate of scoped) {
      let bestSurvivor = null;
      let bestSim = -1;
      for (const kept of layer2Survivors) {
        if (!canArchiveIntoSurvivor(candidate.entry, kept.entry)) continue;
        const sim = pairSim(candidate, kept);
        if (sim >= similarityMergeThreshold && sim > bestSim) {
          bestSim = sim;
          bestSurvivor = kept;
        }
      }
      if (bestSurvivor) {
        archiveProposed.push({
          id: candidate.entry.id,
          title: String(candidate.entry.title || ''),
          scope,
          reason: 'near_duplicate',
          mergedInto: bestSurvivor.entry.id,
          similarity: roundSimilarity(bestSim),
        });
        nearDuplicateCount += 1;
      } else {
        layer2Survivors.push(candidate);
      }
    }

    // Layer 3: Borderline cluster synthesis proposals (never auto-mutated).
    const count = layer2Survivors.length;
    if (count < 2) continue;

    const parent = Array.from({ length: count }, (_, idx) => idx);
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const edgeSims = [];
    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        const sim = pairSim(layer2Survivors[i], layer2Survivors[j]);
        if (sim >= borderlineLow && sim < similarityMergeThreshold) {
          union(i, j);
          edgeSims.push({ i, j, sim });
        }
      }
    }
    if (edgeSims.length === 0) continue;

    const components = new Map();
    for (let i = 0; i < count; i += 1) {
      const root = find(i);
      if (!components.has(root)) components.set(root, []);
      components.get(root).push(i);
    }

    for (const [root, indices] of components) {
      if (indices.length < 2) continue;
      let maxSim = 0;
      for (const edge of edgeSims) {
        if (find(edge.i) === root && edge.sim > maxSim) maxSim = edge.sim;
      }
      const members = indices
        .map((idx) => layer2Survivors[idx].entry)
        .sort(compareSurvivorRank);
      const sourceIds = members.map((item) => item.id);
      const clusterId = `cluster_${crypto.createHash('sha256')
        .update(JSON.stringify([scope, ...[...sourceIds].sort()]))
        .digest('hex')
        .slice(0, 12)}`;

      let { suggestedTitle, suggestedContent } = buildDeterministicSynthesis(members);
      if (llmSynthesizer) {
        const custom = llmSynthesizer({
          clusterId,
          scope,
          items: members,
          maxSimilarity: roundSimilarity(maxSim),
          suggestedTitle,
          suggestedContent,
        });
        if (custom && typeof custom === 'object' && typeof custom.then !== 'function' && !containsCredential(custom)) {
          const customTitle = custom.suggestedTitle ?? custom.title;
          const customContent = custom.suggestedContent ?? custom.content;
          if (typeof customTitle === 'string' && customTitle.trim()) {
            suggestedTitle = clipChars(customTitle, MAX_SUGGESTED_TITLE_CHARS);
          }
          if (typeof customContent === 'string' && customContent.trim()) {
            suggestedContent = clipChars(customContent, MAX_SUGGESTED_CONTENT_CHARS);
          }
        }
      }

      synthesisProposed.push({
        clusterId,
        scope,
        sourceIds,
        titles: members.map((item) => String(item.title || '')),
        maxSimilarity: roundSimilarity(maxSim),
        suggestedTitle,
        suggestedContent,
      });
    }
  }

  synthesisProposed.sort((a, b) => a.scope.localeCompare(b.scope)
    || b.maxSimilarity - a.maxSimilarity
    || a.clusterId.localeCompare(b.clusterId));

  return {
    examined: candidates.length,
    archiveProposed,
    synthesisProposed,
    summary: {
      exactDuplicates: exactDuplicateCount,
      expired: expiredCount,
      nearDuplicates: nearDuplicateCount,
      borderlineClusters: synthesisProposed.length,
    },
  };
}

async function applySleepCycle(store, memberId, options = {}) {
  const {
    confirm = false,
    archiveIds,
    acceptsScope = () => true,
    nowMs = Date.now(),
    similarityMergeThreshold = DEFAULT_SIMILARITY_MERGE_THRESHOLD,
    borderlineLow = DEFAULT_BORDERLINE_LOW,
    dedupAcrossScopes = false,
  } = options;

  if (confirm !== true) {
    throw memoryError(400, 'SLEEP_CONFIRM_REQUIRED', 'Explicit confirmation (confirm: true) is required to apply sleep archival.');
  }
  if (!Array.isArray(archiveIds)) {
    throw memoryError(400, 'INVALID_SLEEP_ARCHIVE_IDS', 'archiveIds must be an array of memory IDs.');
  }

  validateSleepOptions({ nowMs, similarityMergeThreshold, borderlineLow, dedupAcrossScopes });

  const requestedIds = [];
  const seenIds = new Set();
  for (const rawId of archiveIds) {
    if (typeof rawId !== 'string' || !MEMORY_ID.test(rawId)) {
      throw memoryError(400, 'INVALID_SLEEP_ARCHIVE_IDS', 'Each archiveId must be a valid memory ID.');
    }
    if (!seenIds.has(rawId)) {
      seenIds.add(rawId);
      requestedIds.push(rawId);
    }
  }

  if (requestedIds.length === 0) {
    return { ok: true, archivedCount: 0, archivedIds: [], skippedIds: [] };
  }

  const archivedSet = new Set();
  const archivedIds = [];
  let remainingIds = [...requestedIds];
  let scopeValidated = false;

  while (remainingIds.length > 0) {
    let batchArchived = [];

    await store.mutateSuperMasterMemory(memberId, (items) => {
      batchArchived = [];
      const byId = new Map(items.map((item) => [item.id, item]));

      // Validate scope ACL across ALL requestedIds before committing the first chunk so any
      // out-of-scope target fails atomically with 403 before mutating any row.
      if (!scopeValidated) {
        for (const id of requestedIds) {
          const entry = byId.get(id);
          if (entry && !acceptsScope(memoryScope(entry))) {
            throw memoryError(403, 'MEMORY_SCOPE_FORBIDDEN', 'Requested memory is outside your authorized scope.');
          }
        }
      }

      const scopedItems = items.filter((item) => acceptsScope(memoryScope(item)));
      const freshPreview = previewSleepCycle(scopedItems, {
        nowMs,
        similarityMergeThreshold,
        borderlineLow,
        dedupAcrossScopes,
      });
      const eligibleIds = new Set(freshPreview.archiveProposed.map((entry) => entry.id));

      const writes = [];
      for (const id of remainingIds) {
        const current = byId.get(id);
        if (!current) continue;
        const itemScope = memoryScope(current);
        if (!acceptsScope(itemScope)) {
          throw memoryError(403, 'MEMORY_SCOPE_FORBIDDEN', 'Requested memory is outside your authorized scope.');
        }
        if (current.active === false || current.supersededBy || current.pinned || !eligibleIds.has(id)) {
          continue;
        }
        const [archived] = buildMemoryWrite(items, { active: false }, {
          memoryId: id,
          expectedScope: itemScope,
          nowMs,
          checkLimits: false,
        });
        writes.push(archived);
        batchArchived.push(id);
        if (writes.length >= MAX_SLEEP_TX_WRITES) break;
      }

      return writes;
    });

    scopeValidated = true;
    for (const id of batchArchived) {
      archivedSet.add(id);
      archivedIds.push(id);
    }
    remainingIds = remainingIds.filter((id) => !archivedSet.has(id));
    if (batchArchived.length < MAX_SLEEP_TX_WRITES) break;
  }

  const skippedIds = requestedIds.filter((id) => !archivedSet.has(id));

  return {
    ok: true,
    archivedCount: archivedIds.length,
    archivedIds,
    skippedIds,
  };
}

module.exports = {
  DEFAULT_SIMILARITY_MERGE_THRESHOLD,
  DEFAULT_BORDERLINE_LOW,
  MAX_SLEEP_TX_WRITES,
  isExpiringEntry,
  normalizeMemoryText,
  extractNgramVector,
  cosineSimilarity,
  compareSurvivorRank,
  previewSleepCycle,
  applySleepCycle,
};
