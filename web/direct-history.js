(function () {
  'use strict';

  window.HubDirectHistory = ({ getMessageTimestampMs, normalizeUserTextForMatch, normalizeAssistantTextForMatch,
    isTurnTerminalMessage, sameDirectUserId, confirmedNativeMessageIds, nativeAssistantPrompts }) => {
    const nativeSteerParents = new WeakMap();
    const REDACTED_TOKEN_RE = /\[REDACTED(?::[A-Z0-9_]+)?\]/g;
    const isInterruption = (row) => row.role === 'system'
      && ['interrupted', 'failed', 'cancelled', 'stopped'].includes(row.status);

    function matchesRedactedNativeText(hubText, nativeText, { allowPrefix = false } = {}) {
      if (!hubText || !nativeText) return hubText === nativeText;
      if (hubText === nativeText) return true;
      if (allowPrefix && hubText.startsWith(nativeText)) return true;
      if (!nativeText.includes('[REDACTED')) return false;
      const parts = nativeText.split(REDACTED_TOKEN_RE);
      if (parts.length < 2) return false;
      if (parts.join('').replace(/\s+/g, '').length < 4) return false;
      const first = parts[0];
      if (first && !hubText.startsWith(first)) return false;
      const last = parts[parts.length - 1];
      if (!allowPrefix && last && !hubText.endsWith(last)) return false;
      let cursor = first.length;
      const limit = !allowPrefix && last ? hubText.length - last.length : hubText.length;
      if (cursor > limit) return false;
      const endIndex = !allowPrefix && last ? parts.length - 1 : parts.length;
      for (let i = 1; i < endIndex; i++) {
        const seg = parts[i];
        if (!seg) continue;
        const found = hubText.indexOf(seg, cursor);
        if (found < 0 || found + seg.length > limit) return false;
        cursor = found + seg.length;
      }
      return true;
    }

    function directUserTiming(hub, native, hubRows) {
      const hubAt = getMessageTimestampMs(hub);
      const nativeAt = getMessageTimestampMs(native);
      const replyAt = hub.turnId ? getMessageTimestampMs(hubRows
        .find((row) => row.role === 'assistant' && !row._nativeHistory
          && (row.turnId === hub.turnId || row.steeredTurnIds?.includes(hub.turnId)))) : 0;
      const tooEarly = hubAt && nativeAt && nativeAt < hubAt - 5000;
      let tooLate = hubAt && replyAt && nativeAt && nativeAt > replyAt + 5000;
      if (!replyAt && hubAt && nativeAt) {
        const hubContent = normalizeUserTextForMatch(hub.content);
        tooLate = hubRows.some((row) => {
          if (row === hub || row._nativeHistory) return false;
          const end = getMessageTimestampMs(row);
          if (end <= hubAt) return false;
          return (row.role === 'user' && (!(hub.seq > 0 && row.seq > 0) || row.seq > hub.seq)
              && nativeAt >= end && normalizeUserTextForMatch(row.content) === hubContent)
            || (row.turnId === hub.turnId && isInterruption(row) && nativeAt > end + 5000);
        });
      }
      return { hubAt, nativeAt, eligible: !tooEarly && !tooLate,
        distance: hubAt && nativeAt ? Math.abs(hubAt - nativeAt) : Number.MAX_SAFE_INTEGER };
    }

    function matchLegacyDirectSteer(hub, native, prompt, existing, hubRows) {
      if (prompt.delivery !== 'steering' || hub.steeredTurnIds?.length || !hub.turnId || !(hub.seq > 0)) return '';
      const root = existing.find((row) => row.role === 'user' && !row._nativeHistory && row.turnId === hub.turnId);
      const steer = existing.find((row) => row.role === 'user' && !row._nativeHistory && row.turnId
        && sameDirectUserId(row, prompt));
      if (!root || !steer || !(root.seq > 0 && root.seq < steer.seq && steer.seq < hub.seq)) return '';
      const nativeRoot = nativeSteerParents.get(prompt);
      if (nativeRoot && !sameDirectUserId(root, nativeRoot)) return '';
      const hubAt = getMessageTimestampMs(hub);
      const nativeAt = getMessageTimestampMs(native);
      const steerAt = getMessageTimestampMs(prompt);
      if (!steerAt || steerAt < getMessageTimestampMs(root) || nativeAt < steerAt
        || !hubAt || Math.abs(hubAt - nativeAt) > 5000) return '';
      // The last prompt before this receipt must be the steer, with no independent outcome of its own.
      const hasOutcome = (row) => isTurnTerminalMessage(row) || isInterruption(row);
      if (hubRows.some((row) => !row._nativeHistory && (
        (row.role === 'user' && steer.seq < row.seq && row.seq < hub.seq)
        || (row.turnId === steer.turnId && hasOutcome(row))
        || (row.turnId === root.turnId && root.seq < row.seq && row.seq < steer.seq && hasOutcome(row))
      ))) return '';
      return steer.turnId;
    }

    function matchDirectAssistantMessage(existing, candidate, hubRows, userTimes) {
      const content = normalizeAssistantTextForMatch(candidate.content);
      if (!content) return { index: -1 };
      const at = getMessageTimestampMs(candidate);
      let best = -1;
      let bestDistance = Infinity;
      let bestSteer = '';
      for (const [index, previous] of existing.entries()) {
        if ((previous._phaseSessionId || '') !== (candidate._phaseSessionId || '')) continue;
        if (previous.role !== 'assistant' || previous.superMasterRun
          || Boolean(previous._nativeHistory) === Boolean(candidate._nativeHistory)) continue;
        const hub = candidate._nativeHistory ? previous : candidate;
        const native = candidate._nativeHistory ? candidate : previous;
        if (hub.turnId && native.turnId && hub.turnId !== native.turnId) continue;
        const aliases = confirmedNativeMessageIds.get(hub);
        const knownAlias = aliases?.has(native.messageId);
        const previousContent = normalizeAssistantTextForMatch(previous.content);
        const nativeContent = candidate._nativeHistory ? content : previousContent;
        const hubContent = candidate._nativeHistory ? previousContent : content;
        const sameContent = Boolean(nativeContent) && matchesRedactedNativeText(hubContent, nativeContent);
        const truncatedMatch = Boolean(nativeContent) && native.contentTruncated === true
          && matchesRedactedNativeText(hubContent, nativeContent, { allowPrefix: true });
        if (!sameContent && !truncatedMatch) {
          if (knownAlias) return { index };
          continue;
        }
        if (hub.turnId && hub.turnId === native.turnId) return { index };
        if (aliases && !knownAlias) continue;
        const prompt = nativeAssistantPrompts.get(native);
        let legacySteer = '';
        if (prompt) {
          // Prompt identity is stronger than comparing host time with Hub write time.
          if (existing.some((row) => row.role === 'user' && !row._nativeHistory && row.turnId
            && (row.turnId === hub.turnId || hub.steeredTurnIds?.includes(row.turnId))
            && sameDirectUserId(row, prompt))) return { index };
          if (!native.contentTruncated && sameContent) {
            legacySteer = matchLegacyDirectSteer(hub, native, prompt, existing, hubRows);
          }
          if (!legacySteer && !knownAlias) continue;
        }
        if (knownAlias) return { index, legacySteer };
        const previousAt = getMessageTimestampMs(previous);
        const distance = Math.abs(previousAt - at);
        // A prompt between host and Hub timestamps is evidence of a different turn.
        if (!at || !previousAt || distance > 5000 || userTimes.some((time) =>
          Math.min(at, previousAt) < time && time <= Math.max(at, previousAt))) continue;
        if (distance < bestDistance) {
          best = index;
          bestDistance = distance;
          bestSteer = legacySteer;
        } else if (distance === bestDistance) {
          best = -1;
        }
      }
      return { index: best, legacySteer: bestSteer };
    }

    function recordNativeAssistantPrompts(messages) {
      let prompt;
      let interactionRoot;
      for (const message of messages) {
        if (message.role === 'user') {
          prompt = message;
          if (message.delivery !== 'steering') interactionRoot = message;
          else if (message.interactionId && message.interactionId === interactionRoot?.interactionId) {
            nativeSteerParents.set(message, interactionRoot);
          }
        }
        if (prompt && message.role === 'assistant' && message._nativeHistory) nativeAssistantPrompts.set(message, prompt);
      }
    }

    function orderDirectHistoryBySequence(messages, stream) {
      if (!messages.some((row) => row._nativeHistory && !(row.seq > 0))) return messages;
      const phaseOf = (row) => Number(row?._phaseOrder) || 0;
      const position = (message) => Date.parse(message._provisionalCollab) || getMessageTimestampMs(message);
      const sequenced = messages.filter((row) => row.seq > 0)
        .sort((a, b) => (phaseOf(a) - phaseOf(b)) || (a.seq - b.seq));
      const positions = new Map();
      let activePhase = null;
      let latest = 0;
      let inverted = false;
      for (const row of sequenced) {
        const phase = phaseOf(row);
        if (phase !== activePhase) {
          activePhase = phase;
          latest = 0;
        }
        const at = position(row);
        if (at && at < latest) {
          inverted = true;
          // A queued prompt retains its enqueue time. Its live start, when known, is a better replay boundary.
          if (stream && row.role === 'user' && row.turnId && row.turnId === stream.turnId) {
            latest = Math.max(latest, stream.traceStartedAt || 0);
          }
        }
        latest = Math.max(latest, at);
        positions.set(row, latest);
      }
      const hasMultiPhase = messages.some((row) => phaseOf(row) !== 0);
      if (!inverted && !hasMultiPhase) return messages;
      // Use one monotonic time scale within each phase instead of mixing incompatible sequence and time comparisons.
      return messages.slice().sort((a, b) => (phaseOf(a) - phaseOf(b))
        || ((positions.get(a) ?? position(a)) - (positions.get(b) ?? position(b)))
        || (a.seq > 0 && b.seq > 0 ? a.seq - b.seq : Number(b.seq > 0) - Number(a.seq > 0)));
    }

    return {
      directUserTiming,
      matchDirectAssistantMessage,
      matchesRedactedNativeText,
      orderDirectHistoryBySequence,
      recordNativeAssistantPrompts,
    };
  };
})();
