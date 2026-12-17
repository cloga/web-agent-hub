(function () {
  'use strict';

  window.HubDirectHistory = ({ getMessageTimestampMs, normalizeUserTextForMatch,
    isTurnTerminalMessage, sameDirectUserId, nativeAssistantPrompts }) => {
    const nativeSteerParents = new WeakMap();
    const isInterruption = (row) => row.role === 'system'
      && ['interrupted', 'failed', 'cancelled', 'stopped'].includes(row.status);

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
      const position = (message) => Date.parse(message._provisionalCollab) || getMessageTimestampMs(message);
      const sequenced = messages.filter((row) => row.seq > 0).sort((a, b) => a.seq - b.seq);
      const positions = new Map();
      let latest = 0;
      let inverted = false;
      for (const row of sequenced) {
        const at = position(row);
        if (at && at < latest) {
          inverted = true;
          // A queued prompt retains its enqueue time. Its live start, when known, is a better replay boundary.
          if (row.role === 'user' && row.turnId === stream?.turnId) latest = Math.max(latest, stream.traceStartedAt || 0);
        }
        latest = Math.max(latest, at);
        positions.set(row, latest);
      }
      if (!inverted) return messages;
      // Use one monotonic time scale instead of mixing incompatible sequence and time comparisons.
      return messages.slice().sort((a, b) => (positions.get(a) ?? position(a)) - (positions.get(b) ?? position(b))
        || (a.seq > 0 && b.seq > 0 ? a.seq - b.seq : Number(b.seq > 0) - Number(a.seq > 0)));
    }

    return { directUserTiming, matchLegacyDirectSteer, orderDirectHistoryBySequence, recordNativeAssistantPrompts };
  };
})();
