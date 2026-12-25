(function () {
  'use strict';

  const limit = 100;
  const genericHint = /^(?:正在思考(?:并规划下一步)?…|正在处理…|正在深度思考…|正在连接 Copilot 引擎…|正在加载会话上下文…|正在创建 Copilot 会话…|宿主机已收到，正在准备执行…|工具执行(?:结束|完成)，正在分析结果…|.+ 完成，正在分析结果…)$/;
  const lifecycleHint = /^(?:正在启动 Copilot CLI…|Copilot 引擎启动重试中…|原会话已失效，正在创建新 Copilot 会话…|已排队（当前队列 \d+ 条），将在本轮结束后自动执行…)$/;
  let panelId = 0;

  const clean = (text) => typeof text === 'string' ? text.trim() : '';
  const comparable = (text) => clean(text).replace(/\s+/g, ' ');

  function isEcho(label, source, maxLength = 400) {
    const text = comparable(label);
    const original = clean(source);
    return Boolean(text && (text === comparable(original)
      || (original.length > maxLength && text === comparable(original.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '')))));
  }

  function isAlertEcho(label, alert) {
    // The bridge collapses whitespace and bounds turn.tool labels to 160 characters.
    return isEcho(label, comparable(alert?.label), 160);
  }

  const textKey = (stream, epoch = stream.textEpoch || 0) => JSON.stringify([stream.turnId || '', epoch]);

  function recordText(stream, merged, payload, count, snapshotCount) {
    const epoch = stream.textEpoch || 0;
    const next = merged.textEpoch || 0;
    const archived = payload?.textEpoch === next && next > 0 ? clean(payload.archivedText) : '';
    let textParts = stream.textParts;
    function retain(textEpoch, text, after) {
      if (!clean(text)) return;
      const existing = textParts?.find((part) => part.textEpoch === textEpoch);
      if (!existing) textParts = [...(textParts || []), { textEpoch, text, after }].sort((a, b) => a.textEpoch - b.textEpoch);
      else if (text.length > existing.text.length && text.includes(clean(existing.text))) {
        textParts = textParts.map((part) => part === existing ? { ...part, text } : part);
      }
    }
    if (next > epoch) retain(epoch, stream.text, stream.textAfter ?? count);
    // A snapshot only carries the immediately preceding epoch. Keep observed boundaries;
    // for unseen prose, leave room for the tool that may have caused the reset.
    if (archived) {
      const after = next === epoch ? Math.max(0, (stream.textAfter ?? Math.max(count, snapshotCount)) - 1)
        : Math.max(count, snapshotCount - 1);
      retain(next - 1, archived, after);
    }
    const textAfter = next === epoch && stream.textAfter != null ? stream.textAfter
      : clean(merged.text) ? Math.max(count, snapshotCount) : undefined;
    const notes = stream.timelineNotes;
    const remaining = notes?.filter((note) =>
      ![merged.text, archived, next > epoch && stream.text].some((text) => isEcho(note.text, text)));
    return { textParts, textAfter, ...(remaining?.length !== notes?.length ? { timelineNotes: remaining } : {}) };
  }

  function isRunawayHint(stream, label) {
    return /^运行(?:预算(?:告警|熔断)|进度提示)：/.test(clean(label)) || isAlertEcho(label, stream.runawayAlert);
  }

  function parseSubagentNote(text) {
    const s = clean(text);
    if (!s.startsWith('子代理')) return null;
    let m = s.match(/^子代理\s+(.+?)（第\s*(\d+)\s*步）(?:：|$)/);
    if (m) return { name: m[1].trim(), steps: Number(m[2]), kind: 'progress' };
    m = s.match(/^子代理(启动|完成|失败)：(.+?)(?:（共\s*(\d+)\s*步）)?$/);
    if (m) {
      return {
        name: m[2].trim(),
        steps: m[3] ? Number(m[3]) : 0,
        kind: m[1] === '启动' ? 'started' : m[1] === '完成' ? 'completed' : 'failed',
      };
    }
    if (/^子代理已隔离止损：/.test(s)) return { name: '', steps: 0, kind: 'isolated' };
    m = s.match(/^子代理\s+([^：]+)：/);
    if (m) return { name: m[1].trim(), steps: 0, kind: 'progress' };
    return null;
  }

  function coalesceSubagentRows(group) {
    const out = [];
    let progressByName = new Map();
    for (const entry of group) {
      if (entry.ordinal) {
        progressByName = new Map();
        out.push(entry);
        continue;
      }
      const parsed = entry.note ? parseSubagentNote(entry.note.text) : null;
      if (!parsed) {
        out.push(entry);
        continue;
      }
      const decorated = { ...entry, subagent: parsed };
      if (parsed.kind === 'progress' && parsed.name) {
        const prevIdx = progressByName.get(parsed.name);
        if (prevIdx != null) {
          // Keep the first row's key so the DOM node updates in place without flicker.
          out[prevIdx] = { ...decorated, key: out[prevIdx].key };
          continue;
        }
        progressByName.set(parsed.name, out.length);
      } else if (parsed.name && (parsed.kind === 'completed' || parsed.kind === 'failed')) {
        progressByName.delete(parsed.name);
      }
      out.push(decorated);
    }
    return out;
  }

  function summarizeSubagents(rows, hint) {
    const maxByName = new Map();
    const record = (parsed) => {
      if (!parsed?.name || !parsed.steps) return;
      maxByName.set(parsed.name, Math.max(maxByName.get(parsed.name) || 0, parsed.steps));
    };
    for (const entry of rows) {
      record(entry.subagent || (entry.note ? parseSubagentNote(entry.note.text) : null));
    }
    if (hint) record(parseSubagentNote(hint));
    let subagentSteps = 0;
    for (const steps of maxByName.values()) subagentSteps += steps;
    return { subagentCount: maxByName.size, subagentSteps };
  }

  function noteFromHint(stream, label, after, steeredTurnId = '') {
    const notes = stream.timelineNotes || [];
    const last = notes.at(-1);
    // Non-stepped events share a tool ordinal with both preceding and following prose.
    const afterEpoch = clean(stream.text) ? stream.textEpoch || 0 : stream.textParts?.at(-1)?.textEpoch;
    if (!clean(label) || genericHint.test(label) || lifecycleHint.test(label) || isEcho(label, stream.text)
      || isRunawayHint(stream, label)
      || stream.textParts?.some((part) => isEcho(label, part.text))
      || (last?.after === after && last.afterEpoch === afterEpoch && isEcho(last.text, label))) return {};
    const parsed = parseSubagentNote(label);
    if (parsed?.kind === 'progress' && parsed.name) {
      for (let i = notes.length - 1; i >= 0; i--) {
        const prev = notes[i];
        if (prev.after !== after || prev.afterEpoch !== afterEpoch) break;
        const prevParsed = parseSubagentNote(prev.text);
        if (prevParsed?.kind === 'progress' && prevParsed.name === parsed.name) {
          const updated = notes.slice();
          updated[i] = { ...prev, text: clean(label) };
          return { timelineNotes: updated };
        }
      }
    }
    return {
      timelineNotes: [...notes.slice(1 - limit), {
        id: (last?.id || 0) + 1, text: clean(label), after, afterEpoch,
        ...(steeredTurnId ? { steeredTurnId } : {}),
      }],
    };
  }

  function recordSteerPoint(stream, turnId, after, { authoritative = false } = {}) {
    if (!turnId || typeof turnId !== 'string') return {};
    const existing = Array.isArray(stream?.steerPoints) ? stream.steerPoints : [];
    const prev = existing.find((pt) => pt.turnId === turnId);
    if (prev && (prev.authoritative || !authoritative)) return {};
    const afterEpoch = clean(stream?.text) ? stream.textEpoch || 0 : stream?.textParts?.at(-1)?.textEpoch;
    const point = {
      turnId,
      after: Math.max(0, Number.isSafeInteger(after) ? after : 0),
      ...(afterEpoch != null ? { afterEpoch } : {}),
      ...(authoritative ? { authoritative: true } : {}),
    };
    const next = prev ? existing.map((pt) => pt === prev ? point : pt) : [...existing.slice(-9), point];
    return { steerPoints: next };
  }

  function textRecords(stream, count, finalText) {
    const records = (stream.textParts || []).map((part) =>
      ({ ...part, key: part.key || textKey(stream, part.textEpoch) }));
    const key = stream.finalTextKey || textKey(stream);
    const text = finalText ?? stream.text;
    if (clean(text) || finalText != null) {
      const existing = records.find((part) => part.key === key);
      if (existing) existing.text = text;
      else records.push({ key, text, textEpoch: stream.textEpoch || 0, after: stream.textAfter ?? count });
    }
    return records;
  }

  function buildPartsSlice(stream, texts, segRows, {
    fromOrdinal, throughOrdinal, fromTextIdx, throughTextIdx, prevKey, finalKey, isTail, completed, hint, notes,
  }) {
    const segTexts = throughTextIdx >= fromTextIdx ? texts.slice(fromTextIdx, throughTextIdx + 1) : [];
    const output = [];
    let prevAfter = fromOrdinal;
    let lastKey = prevKey;
    let cursor = 0;
    const items = [...segTexts, { after: throughOrdinal, _sentinel: true }];
    for (const [localIdx, text] of items.entries()) {
      const origIdx = fromTextIdx + localIdx;
      const from = Math.min(throughOrdinal, prevAfter);
      const through = Math.max(from, Math.min(throughOrdinal, text.after));
      const start = cursor;
      while (cursor < segRows.length && (text._sentinel || segRows[cursor].after < through
        || (segRows[cursor].after === through && segRows[cursor].afterText < origIdx))) cursor++;
      const group = segRows.slice(start, cursor);
      if (through > from || group.length) {
        const coalesced = coalesceSubagentRows(group);
        const total = Math.max(0, through - from);
        const active = isTail && !completed && !text.key;
        const current = active && !isRunawayHint(stream, hint) && !texts.some((part) => isEcho(hint, part.text)) ? hint : '';
        const { subagentCount, subagentSteps } = summarizeSubagents(coalesced, current);
        output.push({
          type: 'tool_group', key: `group:${lastKey}`, active, from, total,
          subagentCount, subagentSteps,
          rows: coalesced.slice(-limit), hint: current,
          omitted: coalesced.length > limit || (prevKey === 'start' && !start && notes[0]?.id > 1)
            || total > coalesced.filter((entry) => entry.ordinal).length,
        });
      }
      if (text.key) {
        output.push({
          ...text, type: 'text', final: text.key === finalKey,
          active: isTail && !completed && text.key === finalKey,
        });
        prevAfter = Math.max(prevAfter, text.after);
        lastKey = text.key;
      }
    }
    return output;
  }

  function prepareTimelineData(stream, finalText) {
    const notes = stream.timelineNotes || [];
    const tools = stream.tools || [];
    const count = Math.max(stream.totalCount || 0, tools.length);
    const finalKey = stream.finalTextKey || textKey(stream);
    const texts = textRecords(stream, count, finalText);
    const textOrder = new Map(texts.map(({ key }, index) => [key, index]));
    const rows = tools.map((step, index) => {
      const ordinal = step?.ordinal || count - tools.length + index + 1;
      return { key: `tool:${ordinal}`, after: ordinal, afterText: -1, ordinal, step };
    });
    for (const note of notes) {
      const key = note.afterTextKey ?? (note.afterEpoch == null ? null : textKey(stream, note.afterEpoch));
      rows.push({ key: `note:${note.id}`, after: note.after, afterText: textOrder.get(key) ?? -1, note });
    }
    rows.sort((a, b) => a.after - b.after || a.afterText - b.afterText);
    return { notes, tools, count, finalKey, texts, textOrder, rows };
  }

  function parts(stream, { completed = false, hint = '', finalText } = {}) {
    const { notes, count, finalKey, texts, rows } = prepareTimelineData(stream, finalText);
    return buildPartsSlice(stream, texts, rows, {
      fromOrdinal: 0, throughOrdinal: count, fromTextIdx: 0, throughTextIdx: texts.length - 1,
      prevKey: 'start', finalKey, isTail: true, completed, hint, notes,
    });
  }

  function resolveSteerBoundaries(stream, steerPrompts, { tools, count, texts, textOrder, finalKey }, completed = false) {
    if (!Array.isArray(steerPrompts) || !steerPrompts.length) return [];
    const points = new Map((stream.steerPoints || []).map((pt) => [pt.turnId, pt]));
    const firstRunning = completed ? Infinity : tools.reduce((min, step, index) => (
      step?.status === 'running' ? Math.min(min, step.ordinal || count - tools.length + index + 1) : min
    ), Infinity);
    const maxAfter = Number.isFinite(firstRunning) ? Math.max(0, firstRunning - 1) : count;
    const maxTextIdx = completed && finalKey && textOrder.has(finalKey) ? textOrder.get(finalKey) - 1 : texts.length - 1;
    const boundaries = [];
    let minAfter = 0;
    let minTextIdx = -1;
    for (const item of steerPrompts) {
      const turnId = typeof item === 'string' ? item : item?.turnId;
      if (!turnId) continue;
      const pt = points.get(turnId);
      let after = null;
      let afterTextIdx = -1;
      if (pt) {
        after = Math.max(minAfter, Math.min(maxAfter, pt.after || 0));
        const key = pt.afterTextKey ?? (pt.afterEpoch == null ? null : textKey(stream, pt.afterEpoch));
        if (key != null && textOrder.has(key)) {
          afterTextIdx = textOrder.get(key);
        } else if (pt.afterEpoch != null) {
          for (let i = 0; i < texts.length; i++) {
            if (texts[i].after < after || (texts[i].after === after && texts[i].textEpoch <= pt.afterEpoch)) afterTextIdx = i;
          }
        } else {
          for (let i = 0; i < texts.length; i++) {
            if (texts[i].after < after) afterTextIdx = i;
          }
        }
      } else if (Number.isFinite(item?.at) && item.at > 0) {
        const timed = tools.map((step, index) => ({
          ordinal: step?.ordinal || count - tools.length + index + 1,
          at: typeof step?.at === 'number' ? step.at : NaN,
        })).filter((entry) => Number.isFinite(entry.at) && entry.at > 0);
        const beforeAt = timed.filter((entry) => entry.at <= item.at);
        const afterAt = timed.filter((entry) => entry.at > item.at);
        if (beforeAt.length && afterAt.length) {
          after = Math.max(minAfter, Math.min(maxAfter, beforeAt.at(-1).ordinal));
          for (let i = 0; i < texts.length; i++) {
            if (texts[i].after <= after) afterTextIdx = i;
          }
        }
      }
      if (after === null) continue;
      afterTextIdx = Math.max(minTextIdx, Math.min(maxTextIdx, afterTextIdx));
      boundaries.push({ turnId, after, afterTextIdx });
      minAfter = after;
      minTextIdx = afterTextIdx;
    }
    return boundaries;
  }

  function steerSplitKey(stream, steerPrompts = []) {
    const pts = (stream?.steerPoints || []).map((pt) => `${pt.turnId}:${pt.after}:${pt.afterEpoch ?? ''}:${pt.authoritative ? 1 : 0}`).join(',');
    if (!Array.isArray(steerPrompts) || !steerPrompts.length) return pts;
    const boundaries = resolveSteerBoundaries(stream, steerPrompts, prepareTimelineData(stream), false);
    return `${pts}|${boundaries.map((b) => `${b.turnId}:${b.after}:${b.afterTextIdx}`).join(',')}`;
  }

  function segments(stream, steerPrompts = [], { completed = false, hint = '', finalText } = {}) {
    const data = prepareTimelineData(stream, finalText);
    const boundaries = resolveSteerBoundaries(stream, steerPrompts, data, completed);
    if (!boundaries.length) {
      return {
        before: [],
        tail: buildPartsSlice(stream, data.texts, data.rows, {
          fromOrdinal: 0, throughOrdinal: data.count, fromTextIdx: 0, throughTextIdx: data.texts.length - 1,
          prevKey: 'start', finalKey: data.finalKey, isTail: true, completed, hint, notes: data.notes,
        }),
      };
    }
    const splitTurnIds = new Set(boundaries.map((b) => b.turnId));
    const activeRows = data.rows.filter((row) => !(row.note?.steeredTurnId && splitTurnIds.has(row.note.steeredTurnId)));
    const before = [];
    let rowCursor = 0;
    let prevBoundary = null;
    for (const boundary of boundaries) {
      const start = rowCursor;
      while (rowCursor < activeRows.length) {
        const row = activeRows[rowCursor];
        const inSeg = row.ordinal
          ? row.ordinal <= boundary.after
          : row.after < boundary.after || (row.after === boundary.after && row.afterText <= boundary.afterTextIdx);
        if (!inSeg) break;
        rowCursor++;
      }
      const segParts = buildPartsSlice(stream, data.texts, activeRows.slice(start, rowCursor), {
        fromOrdinal: prevBoundary ? prevBoundary.after : 0,
        throughOrdinal: boundary.after,
        fromTextIdx: prevBoundary ? prevBoundary.afterTextIdx + 1 : 0,
        throughTextIdx: boundary.afterTextIdx,
        prevKey: prevBoundary ? `steer:${prevBoundary.turnId}` : 'start',
        finalKey: data.finalKey,
        isTail: false,
        completed: true,
        hint: '',
        notes: data.notes,
      });
      if (segParts.length) before.push({ turnId: boundary.turnId, parts: segParts });
      prevBoundary = boundary;
    }
    const tail = buildPartsSlice(stream, data.texts, activeRows.slice(rowCursor), {
      fromOrdinal: prevBoundary.after,
      throughOrdinal: data.count,
      fromTextIdx: prevBoundary.afterTextIdx + 1,
      throughTextIdx: data.texts.length - 1,
      prevKey: `steer:${prevBoundary.turnId}`,
      finalKey: data.finalKey,
      isTail: true,
      completed,
      hint,
      notes: data.notes,
    });
    return { before, tail };
  }

  function combineTraces(traceParts, turnId, { traceCount, normalizeExecutionStep, hasExecutionEvidence }) {
    if (traceParts.length === 1 && traceParts[0].turnId === turnId) return traceParts[0];
    let totalCount = 0;
    const tools = [];
    const timelineNotes = [];
    const textParts = [];
    const steerPoints = [];
    const steeredTurnIds = [];
    for (const part of traceParts) {
      const count = Math.max(traceCount(part), part.tools.length);
      part.tools.forEach((step, index) => {
        tools.push({ ...normalizeExecutionStep(step), ordinal: totalCount + (step.ordinal || count - part.tools.length + index + 1) });
      });
      for (const note of part.timelineNotes || []) {
        const afterTextKey = note.afterTextKey ?? (note.afterEpoch == null ? textParts.at(-1)?.key : textKey(part, note.afterEpoch));
        timelineNotes.push({ ...note, after: totalCount + note.after, afterTextKey, id: timelineNotes.length + 1 });
      }
      for (const pt of part.steerPoints || []) {
        const afterTextKey = pt.afterTextKey ?? (pt.afterEpoch == null ? textParts.at(-1)?.key : textKey(part, pt.afterEpoch));
        if (!steerPoints.some((item) => item.turnId === pt.turnId)) {
          steerPoints.push({ ...pt, after: totalCount + pt.after, ...(afterTextKey ? { afterTextKey } : {}) });
        }
      }
      for (const id of part.steeredTurnIds || []) {
        if (id && !steeredTurnIds.includes(id)) steeredTurnIds.push(id);
      }
      if (part.text || part.textParts?.length) {
        for (const text of textRecords(part, count)) {
          textParts.push({ ...text, after: totalCount + text.after });
        }
      }
      totalCount += count;
    }
    const last = traceParts.at(-1);
    const counted = (part) => Number.isSafeInteger(part.traceRevision);
    return {
      turnId, tools, totalCount, timelineNotes, textParts, processTurnId: last.turnId,
      ...(steerPoints.length ? { steerPoints } : {}),
      ...(steeredTurnIds.length ? { steeredTurnIds } : {}),
      textEpoch: last.textEpoch, finalTextKey: last.finalTextKey || (textParts.length ? textKey(last) : undefined),
      ...mergeAlerts(traceParts),
      traceRevision: traceParts.some(counted) ? 0 : undefined,
      traceIncomplete: traceParts.some((part) => (part.traceIncomplete && hasExecutionEvidence(part))
        || (!counted(part) && part.tools.length)),
    };
  }

  const ALERT_SEVERITY_RANK = { info: 1, warning: 2, error: 3 };

  function alertSeverityRank(alert) {
    return ALERT_SEVERITY_RANK[alert?.severity] || ALERT_SEVERITY_RANK.warning;
  }

  function normalizeAlert(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = clean(raw.label).slice(0, 240);
    if (!label) return null;
    const severity = raw.severity === 'error' ? 'error'
      : raw.severity === 'info' ? 'info'
        : 'warning';
    return {
      code: clean(raw.code).slice(0, 64),
      severity,
      label,
    };
  }

  function patchAlert(stream, payload) {
    const next = normalizeAlert(payload?.runawayAlert);
    if (!next) return {};
    const current = normalizeAlert(stream?.runawayAlert);
    if (current && alertSeverityRank(next) < alertSeverityRank(current)) return {};
    return { runawayAlert: next };
  }

  function mergeAlerts(parts) {
    if (!Array.isArray(parts)) return {};
    let chosen = null;
    for (const part of parts) {
      const candidate = normalizeAlert(part?.runawayAlert);
      if (!candidate) continue;
      if (!chosen || alertSeverityRank(candidate) >= alertSeverityRank(chosen)) chosen = candidate;
    }
    return chosen ? { runawayAlert: chosen } : {};
  }

  function createGroup() {
    const card = document.createElement('section');
    card.className = 'live-process-card';
    const disclosure = document.createElement('details');
    disclosure.className = 'activity-trace';
    const summary = document.createElement('summary');
    const label = document.createElement('span');
    label.className = 'activity-trace-label';
    summary.appendChild(label);
    disclosure.appendChild(summary);
    const panel = document.createElement('div');
    panel.className = 'live-progress-feed';
    panel.dataset.liveProgressFeed = '1';
    panel.id = `live-process-timeline-${++panelId}`;
    summary.setAttribute('aria-controls', panel.id);
    const body = document.createElement('div');
    body.className = 'live-process-body';
    const omitted = document.createElement('div');
    omitted.className = 'live-process-omitted';
    omitted.textContent = '部分步骤未保留或尚未同步';
    const list = document.createElement('ol');
    list.className = 'activity-trace-list';
    list.setAttribute('role', 'list');
    const current = document.createElement('div');
    body.append(omitted, list, current);
    panel.appendChild(body);
    card.append(disclosure, panel);
    const syncPanel = () => { panel.inert = card.classList.contains('is-completed') && !disclosure.open; };
    card._process = { disclosure, label, list, current, omitted, syncPanel, nodes: new Map() };
    disclosure.addEventListener('toggle', syncPanel);
    return card;
  }

  function renderTool(node, { ordinal, step }, { text, time }) {
    const signature = JSON.stringify([ordinal, time, text, step?.errorKind]);
    if (node._stepSignature === signature) return;
    node._stepSignature = signature;
    node.value = ordinal;
    node.classList.toggle('is-running', step?.status === 'running');
    let number = node.querySelector('.trace-step-num');
    let label = node.querySelector('.trace-step-text');
    let stamp = node.querySelector('.trace-step-time');
    if (!number) {
      number = document.createElement('span');
      number.className = 'trace-step-num';
      number.setAttribute('aria-hidden', 'true');
      number.textContent = `${ordinal}.`;
      label = document.createElement('span');
      label.className = 'trace-step-text';
      node.append(number, label);
    }
    if (time && !stamp) {
      stamp = document.createElement('span');
      stamp.className = 'trace-step-time';
      label.before(stamp);
    } else if (!time && stamp) {
      stamp.remove();
      stamp = null;
    }
    if (stamp && stamp.textContent !== time) stamp.textContent = time;
    label.textContent = text;
    globalThis.HubToolTelemetry?.decorateStep(label, step);
  }

  function updateGroup(card, part, { groupTitle, appendInline, describeTool, segmented = false }) {
    const { disclosure, label, list, current, omitted, syncPanel, nodes } = card._process;
    const title = groupTitle(part.total, {
      segmented: Boolean(segmented || part.from > 0),
      subagentCount: part.subagentCount || 0,
      subagentSteps: part.subagentSteps || 0,
    });
    if (disclosure.title !== title) disclosure.title = title;
    const heading = `${part.active ? '处理过程' : '处理完成'} · ${title}`;
    if (label.textContent !== heading) label.textContent = heading;
    card.classList.toggle('is-completed', !part.active);
    const { rows, hint } = part;
    const scrollTop = list.scrollTop;
    const keep = new Set(rows.map((row) => row.key));
    for (const [key, node] of nodes) {
      if (keep.has(key)) continue;
      node.remove();
      nodes.delete(key);
    }
    const hasTime = rows.some(({ step }) => step?.at != null);
    const active = hint ? rows.findLastIndex(({ step, note }) =>
      isEcho(hint, note?.text || (typeof step === 'string' ? step : step?.label))) : -1;
    const running = part.active ? rows.findLastIndex(({ step }) => step?.status === 'running') : -1;
    const preview = running >= 0 ? running : active;
    let cursor = list.firstElementChild;
    rows.forEach((entry, index) => {
      let node = nodes.get(entry.key);
      if (!node) {
        node = document.createElement('li');
        nodes.set(entry.key, node);
      }
      if (entry.note) {
        node.classList.add('live-progress-note');
        const sub = entry.subagent || parseSubagentNote(entry.note.text);
        node.classList.toggle('live-progress-subagent', Boolean(sub));
        if (sub) node.dataset.subagentKind = sub.kind;
        else delete node.dataset.subagentKind;
        node.classList.toggle('live-progress-current', index === active);
        if (node._text !== entry.note.text) {
          node.textContent = '';
          appendInline(node, entry.note.text);
          node._text = entry.note.text;
        }
      } else {
        renderTool(node, entry, describeTool(entry.step, hasTime));
      }
      node.toggleAttribute('data-process-preview', index === rows.length - 1
        || index === (preview >= 0 && preview < rows.length - 1 ? preview : rows.length - 2));
      if (node === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(node, cursor);
    });
    // Older workers can echo the archived text as the current status. Show it only once.
    const currentText = active < 0 ? hint : '';
    if (current._text !== currentText) {
      current.textContent = '';
      appendInline(current, currentText);
      current._text = currentText;
    }
    current.hidden = !currentText;
    current.classList.toggle('live-progress-current', Boolean(currentText));
    omitted.hidden = !part.omitted;
    if (scrollTop && list.scrollTop !== scrollTop) list.scrollTo({ top: scrollTop, behavior: 'instant' });
    syncPanel();
  }

  function updateAlert(timeline, raw) {
    const alert = normalizeAlert(raw);
    let banner = timeline.querySelector(':scope > [data-live-runaway-alert]');
    if (!alert) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'live-runaway-alert';
      banner.dataset.liveRunawayAlert = '1';
      banner.setAttribute('role', 'alert');
      timeline.appendChild(banner);
    }
    banner.dataset.severity = alert.severity;
    banner.className = alert.severity === 'error'
      ? 'live-runaway-alert is-error'
      : alert.severity === 'info'
        ? 'live-runaway-alert is-info'
        : 'live-runaway-alert';
    if (banner.textContent !== alert.label) banner.textContent = alert.label;
  }

  function adoptFinalContent(node, saved, rebind) {
    const children = [...saved.childNodes];
    if (node.childNodes.length !== children.length) {
      node.replaceChildren(...children);
      return;
    }
    children.forEach((next, index) => {
      const child = node.childNodes[index];
      // Equal markup does not carry the saved Markdown or quote button's event listeners.
      if ((rebind && next.nodeName === 'BUTTON') || !child.isEqualNode(next)) {
        const keepFocus = child === document.activeElement && next.nodeName === 'BUTTON';
        child.replaceWith(next);
        if (keepFocus) next.focus({ preventScroll: true });
      } else if (rebind && next.querySelector?.('button')) adoptFinalContent(child, next, rebind);
    });
  }

  function updateText(node, part, { finalBubble, finalContentKey, renderMarkdown }) {
    node.toggleAttribute('data-live-stream-bubble', part.active);
    const saved = part.final && finalBubble;
    if (saved) {
      if (node._saved !== saved) {
        adoptFinalContent(node, saved, !node._saved || node._finalContentKey !== finalContentKey);
        node._saved = saved;
        node._finalContentKey = finalContentKey;
      }
    } else if (node._streamText !== part.text) {
      const draft = document.createElement('div');
      renderMarkdown(draft, part.text);
      node.replaceChildren(...draft.childNodes);
    }
    node._streamText = part.text;
  }

  function update(timeline, stream, options) {
    const nodes = new Map(Array.from(timeline.querySelectorAll(':scope > [data-timeline-key]'),
      (node) => [node.dataset.timelineKey, node]));
    let cursor = timeline.firstElementChild;
    const items = Array.isArray(options.partsOverride) ? options.partsOverride : parts(stream, options);
    const totalMainCalls = Math.max(stream?.totalCount || 0, (stream?.tools || []).length);
    for (const part of items) {
      let node = nodes.get(part.key);
      if (!node && part.type === 'tool_group' && part.active && Array.isArray(options.partsOverride)) {
        const reused = [...nodes.values()].findLast((n) => n.dataset.timelinePart === 'tool_group');
        if (reused) {
          nodes.delete(reused.dataset.timelineKey);
          reused.dataset.timelineKey = part.key;
          node = reused;
        }
      }
      if (!node) {
        node = part.type === 'text' ? document.createElement('div') : createGroup();
        node.dataset.timelineKey = part.key;
        node.dataset.timelinePart = part.type;
        if (part.type === 'text') {
          node.className = 'msg-bubble md-body';
          node.dataset.textEpoch = String(part.textEpoch);
        } else options.mountGroup(node, part.key);
        timeline.insertBefore(node, cursor);
      }
      cursor = node.nextElementSibling;
      nodes.delete(part.key);
      if (part.type === 'text') updateText(node, part, options);
      else {
        const segmented = part.from > 0 || (totalMainCalls > 0 && part.total < totalMainCalls);
        updateGroup(node, part, segmented ? { ...options, segmented: true } : options);
      }
    }
    for (const node of nodes.values()) {
      if (node.dataset.timelinePart === 'tool_group' || Array.isArray(options.partsOverride)) node.remove();
    }
    updateAlert(timeline, options.omitAlert ? null : stream.runawayAlert);
  }

  function splitCompletedTimelines(orderedMessages, replyTimelines, getMessageTimestampMs) {
    const before = new Map();
    const overrides = new Map();
    for (const [anchor, trace] of replyTimelines) {
      if (!trace?.steeredTurnIds?.length) continue;
      const anchorIdx = orderedMessages.indexOf(anchor);
      if (anchorIdx <= 0) continue;
      const steerSet = new Set(trace.steeredTurnIds);
      const steerPrompts = [];
      for (let i = 0; i < anchorIdx; i++) {
        const msg = orderedMessages[i];
        if (msg?.role === 'user' && msg.turnId && steerSet.has(msg.turnId)) {
          steerPrompts.push({ turnId: msg.turnId, at: getMessageTimestampMs(msg), msg });
        }
      }
      if (!steerPrompts.length) continue;
      const { before: segs, tail } = segments(trace, steerPrompts, { completed: true, finalText: anchor.content || '' });
      if (!segs.length) continue;
      overrides.set(anchor, tail);
      for (const seg of segs) {
        const target = steerPrompts.find((p) => p.turnId === seg.turnId)?.msg;
        if (!target) continue;
        if (!before.has(target)) before.set(target, []);
        before.get(target).push({
          _steerSegmentAnchor: { stream: trace, turnId: trace.turnId, beforeTurnId: seg.turnId, parts: seg.parts, completed: true },
        });
      }
    }
    if (!before.size) return { orderedMessages, overrides };
    return {
      orderedMessages: orderedMessages.flatMap((msg) => [...(before.get(msg) || []), msg]),
      overrides,
    };
  }

  function placeLiveSteerSegments(stream, ordered, prompts, before, covered, { getMessageTimestampMs, coveredAssistantProgress }) {
    if (!stream?.steeredTurnIds?.length) return null;
    const steered = stream.steeredTurnIds.map((id) => prompts.get(id)).filter(Boolean)
      .sort((a, b) => ordered.indexOf(a) - ordered.indexOf(b));
    if (!steered.length) return null;
    const steerPrompts = steered.map((msg) => ({ turnId: msg.turnId, at: getMessageTimestampMs(msg) }));
    for (const seg of segments(stream, steerPrompts, { hint: stream.tool || '' }).before) {
      const target = prompts.get(seg.turnId);
      if (!target) continue;
      if (!before.has(target)) before.set(target, []);
      before.get(target).push({ _steerSegmentAnchor: { stream, turnId: stream.turnId, beforeTurnId: seg.turnId, parts: seg.parts } });
      const segText = seg.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n\n');
      if (segText) {
        const preNative = ordered.slice(0, ordered.indexOf(target)).filter((msg) => msg.role === 'assistant' && msg._nativeHistory);
        for (const msg of coveredAssistantProgress(preNative, segText)) covered.add(msg);
      }
    }
    return steerPrompts;
  }

  function formatTraceTitle(stream, count, { segmented = false, subagentCount = 0, subagentSteps = 0 } = {}) {
    if (!Number.isSafeInteger(stream?.traceRevision)) return '执行轨迹（调用总数未知）';
    const subagentSuffix = subagentSteps > 0
      ? (subagentCount > 1 ? ` · ${subagentCount} 个子代理共 ${subagentSteps} 步` : ` · 子代理 ${subagentSteps} 步`)
      : '';
    if (stream.traceIncomplete) return `执行轨迹（已确认 ${count} 次，实际总数未知${subagentSuffix}）`;
    const mainLabel = segmented ? `本段 ${count} 次主调用` : `累计 ${count} 次`;
    return `执行轨迹（${mainLabel}${subagentSuffix}）`;
  }

  function isTaskCompleteFinishPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const step = payload.step && typeof payload.step === 'object' ? payload.step : null;
    const name = clean(step?.name || payload.name || payload.toolName).toLowerCase();
    const status = clean(step?.status || payload.status).toLowerCase();
    const phase = clean(payload.phase).toLowerCase();
    if (name === 'task_complete' && payload.success !== false && status !== 'failed') {
      return phase === 'finish' || status === 'success' || status === 'finished';
    }
    return /^task_complete\s*完成/.test(clean(payload.label));
  }

  function shouldClearStreamOnReconcile({
    stream, streamingTurnId = '', incoming = [], isTurnTerminalMessage,
    hostSessionActive, hostOnline = true, isRelaySession = false, session = null, now = Date.now(),
  } = {}) {
    const turnIds = new Set([streamingTurnId, stream?.turnId, ...(Array.isArray(stream?.steeredTurnIds) ? stream.steeredTurnIds : [])].filter(Boolean));
    if (turnIds.size > 0 && typeof isTurnTerminalMessage === 'function'
      && Array.isArray(incoming) && incoming.some((m) => turnIds.has(m?.turnId) && isTurnTerminalMessage(m))) {
      return { clear: true, reason: 'terminal_message' };
    }
    if (!stream || stream.awaiting || stream.queued || isRelaySession || hostOnline === false || hostSessionActive !== false) {
      return { clear: false, reason: '' };
    }
    if (!session || session.kind === 'room' || session.isSuperMaster) return { clear: false, reason: '' };
    const tools = Array.isArray(stream.tools) ? stream.tools : [];
    if (tools.some((step) => step && step.status === 'running')) return { clear: false, reason: '' };
    const lastActivity = Number(stream.lastProgressAt || stream.startedAt || 0);
    if (!(lastActivity > 0)) return { clear: false, reason: '' };
    const idleMs = now - lastActivity;
    const hasTaskCompleteDone = tools.some((step) => clean(step?.name).toLowerCase() === 'task_complete' && step.status === 'success')
      || /^task_complete\s*完成/.test(clean(stream.tool));
    if (hasTaskCompleteDone && idleMs >= 5000) return { clear: true, reason: 'idle_after_task_complete' };
    if (idleMs >= 30000) return { clear: true, reason: 'idle_stale_stream' };
    return { clear: false, reason: '' };
  }

  window.LiveStreamTimeline = Object.freeze({
    recordText, noteFromHint, recordSteerPoint, parts, segments, combineTraces, splitCompletedTimelines, placeLiveSteerSegments,
    textRecords, textKey, update, steerSplitKey, isAlertEcho, normalizeAlert, patchAlert, mergeAlerts, formatTraceTitle,
    isTaskCompleteFinishPayload, shouldClearStreamOnReconcile,
  });
})();
