'use strict';

const { canMemberAccessSession, sha256Hex } = require('./auth');
const { HOST_ONLINE_TTL_MS, isHostExecutionHealthy } = require('./hostCapacity');
const { roomSweepSignal } = require('./roomSweepDeadline');
const { isInteractiveSuperMasterSession, shouldDeferBackgroundWake } = require('./superMaster');
const { withSuperMasterLease } = require('./superMasterSessions');

const WAKE_COOLDOWN_MS = 60 * 60_000;

async function wakeSuperMasterOnStall({
  store, member, source, findings, nowMs,
  submit = (...args) => require('../functions/sessionQueue').submitSessionTurn(...args),
}) {
  if (!findings.length || member?.role !== 'owner') return false;
  const key = `!throughput-wake:${sha256Hex(member.memberId)}`;
  const slot = await store.getProtocolProbe(key);
  if (slot?.value?.[source] > nowMs) return false;
  const sessions = await store.listSessionsForMember(member.memberId, false);
  const ownerSession = sessions.filter((s) => s.memberId === member.memberId && isInteractiveSuperMasterSession(s))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.sessionId.localeCompare(b.sessionId))[0];
  if (!ownerSession || shouldDeferBackgroundWake(ownerSession)) return false;
  const result = await withSuperMasterLease(store, ownerSession.sessionId, async (session) => {
    roomSweepSignal()?.throwIfAborted();
    if (session.memberId !== member.memberId || !isInteractiveSuperMasterSession(session)
      || shouldDeferBackgroundWake(session)) return false;
    const [host, node] = await Promise.all([store.getHost(session.hostId), store.getAgentNode(session.hostId)]);
    if (!host || !(nowMs - Date.parse(host.lastSeenAt) < HOST_ONLINE_TTL_MS) || host.draining
      || !isHostExecutionHealthy(host, { requireSdk: host.adapterType === 'copilot-cli' })
      || [host, host.capabilities, host.controlPlane].some((entry) => entry?.readonlyCapable === false)
      || !canMemberAccessSession(member, session, node)) return false;
    // Reserve before queuing: an ambiguous response may follow durable acceptance.
    const reserved = await store.saveProtocolProbe(key, slot?.etag, {
      ...slot?.value, [source]: nowMs + WAKE_COOLDOWN_MS,
    });
    if (!reserved) return false;
    const response = await submit(store, session.sessionId, member, {
      executionMode: 'readonly',
      prompt: `[Automatic Hub throughput alert: ${source}]\n${JSON.stringify(findings.slice(0, 6))}\n`
        + 'Inspect the current GitHub and Hub ledger evidence. Report the blocker and next action under existing gates. '
        + 'This alert is not approval to edit, merge, deploy, redispatch, or bypass a human boundary.',
    }, { superMasterLeaseToken: session.superMasterLease.token });
    if (response?.status !== 202 || !response.jsonBody?.turnId) {
      throw new Error(`Throughput wake was not accepted (${Number(response?.status) || 'unknown status'}).`);
    }
    return true;
  });
  return result === true;
}

module.exports = { wakeSuperMasterOnStall };
