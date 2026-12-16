'use strict';

const { redact } = require('./anomalyInbox');

const LIVE_E2E_TRACKS = Object.freeze(['web_live', 'api_live', 'protocol_live', 'canary_observation', 'exempt']);
const normalizeDeployedCommit = (sha) => typeof sha === 'string' && sha.length === 40
  && /^(?!0{40}$)[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : '';

// undefined = absent (v1 compatibility); null = explicitly present but invalid.
function parseLiveE2e(evidence) {
  if (!evidence || !Object.hasOwn(evidence, 'live_e2e')) return undefined;
  const raw = evidence.live_e2e;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 1
    || !Object.hasOwn(raw, 'track') || !LIVE_E2E_TRACKS.includes(raw.track)) return null;
  return { track: raw.track };
}

function isDocOrTestPath(file) {
  if (typeof file !== 'string' || /[\\:\u0000-\u001f\u007f]/u.test(file)
    || file.split('/').some(part => !part || part === '.' || part === '..') || file.startsWith('.github/workflows/')) return false;
  // Markdown in runtime, actions, skills or configuration may be executable
  // prompt/config input. Only allow documentation in explicitly known places.
  const packageReadme = /^(?:(?:api|adapters\/(?:copilot-worker|dsh-plugin))\/)?README\.md$/u;
  return packageReadme.test(file) || ['SECURITY.md', 'SETUP_BY_AGENT.md', 'CHANGELOG.md', 'CONTRIBUTING.md'].includes(file)
    || file.startsWith('docs/') || /^web\/[^/]+\.test\.[cm]?js$/u.test(file)
    || /^(?:(?:api|scripts)\/test|adapters\/[^/]+\/test)\//u.test(file);
}

function isExemptFileChange(change) {
  return ['added', 'modified', 'removed', 'renamed', 'copied'].includes(change?.status) && isDocOrTestPath(change.filename)
    && ((!['renamed', 'copied'].includes(change.status) && !Object.hasOwn(change, 'previous_filename')) || isDocOrTestPath(change.previous_filename));
}

function mergedReleaseFields(track) {
  return { stage: 'merged', deployedCommit: '', liveVerified: false,
    probeTrack: LIVE_E2E_TRACKS.includes(track) ? track : '', probeEvidence: '', checkedAt: '' };
}

// The caller passes only the server ledger, never worker delivery evidence. Old
// nested release fields remain unchanged; no deployment is inferred from merge.
function projectLiveRelease(ledger) {
  if (!ledger || typeof ledger !== 'object') return {};
  const result = mergedReleaseFields(ledger.probeTrack);
  const commit = typeof ledger.deployedCommit === 'string' && /^[a-f0-9]{40}$/i.test(ledger.deployedCommit) && ledger.deployedCommit;
  if (commit && ['deployed', 'live_verified', 'live_failed'].includes(ledger.stage)) {
    result.stage = 'deployed';
    result.deployedCommit = commit.toLowerCase();
    const checkedAt = typeof ledger.checkedAt === 'string' && Number.isFinite(Date.parse(ledger.checkedAt)) && ledger.checkedAt;
    const probeEvidence = typeof ledger.probeEvidence === 'string' && ledger.probeEvidence.trim().slice(0, 1000);
    if (['live_verified', 'live_failed'].includes(ledger.stage) && ledger.liveVerified === (ledger.stage === 'live_verified')
      && result.probeTrack && result.probeTrack !== 'exempt' && checkedAt && probeEvidence) {
      Object.assign(result, { stage: ledger.stage, liveVerified: ledger.liveVerified, checkedAt, probeEvidence });
    }
    return result;
  }
  return ledger.stage === 'merged' || ledger.merged?.status === 'confirmed' ? result : {};
}

function projectConfirmedLiveRelease(ledger) {
  const deployedCommit = normalizeDeployedCommit(ledger?.deployed?.sha);
  if (ledger?.deployed?.status === 'confirmed' && deployedCommit) {
    const observed = normalizeDeployedCommit(ledger.deployedCommit) === deployedCommit
      && ['live_verified', 'live_failed'].includes(ledger.stage);
    const projection = projectLiveRelease({ ...ledger, deployedCommit, stage: observed ? ledger.stage : 'deployed' });
    return { ...projection, probeEvidence: redact(projection.probeEvidence, 1000) };
  }
  return ledger?.merged?.status === 'confirmed' || ledger?.stage === 'merged' ? mergedReleaseFields(ledger.probeTrack) : null;
}

module.exports = {
  LIVE_E2E_TRACKS, parseLiveE2e, isExemptFileChange, mergedReleaseFields, projectLiveRelease, projectConfirmedLiveRelease, normalizeDeployedCommit,
};
