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
    return /^运行预算(?:告警|熔断)：/.test(clean(label)) || isAlertEcho(label, stream.runawayAlert);
  }

  function noteFromHint(stream, label, after) {
    const notes = stream.timelineNotes || [];
    const last = notes.at(-1);
    // Non-stepped events share a tool ordinal with both preceding and following prose.
    const afterEpoch = clean(stream.text) ? stream.textEpoch || 0 : stream.textParts?.at(-1)?.textEpoch;
    if (!clean(label) || genericHint.test(label) || lifecycleHint.test(label) || isEcho(label, stream.text)
      || isRunawayHint(stream, label)
      || stream.textParts?.some((part) => isEcho(label, part.text))
      || (last?.after === after && last.afterEpoch === afterEpoch && isEcho(last.text, label))) return {};
    return { timelineNotes: [...notes.slice(1 - limit), { id: (last?.id || 0) + 1, text: clean(label), after, afterEpoch }] };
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

  function parts(stream, { completed = false, hint = '', finalText } = {}) {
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
    const output = [];
    let previous;
    let cursor = 0;
    for (const [index, text] of [...texts, { after: count }].entries()) {
      const from = Math.min(count, previous?.after ?? 0);
      const through = Math.min(count, text.after);
      const start = cursor;
      while (cursor < rows.length && (rows[cursor].after < through
        || (rows[cursor].after === through && rows[cursor].afterText < index))) cursor++;
      const group = rows.slice(start, cursor);
      if (through > from || group.length) {
        const total = through - from;
        const active = !completed && !text.key;
        const current = active && !isRunawayHint(stream, hint) && !texts.some((part) => isEcho(hint, part.text)) ? hint : '';
        output.push({
          type: 'tool_group', key: `group:${previous?.key || 'start'}`, active, total,
          rows: group.slice(-limit), hint: current,
          omitted: group.length > limit || (!start && notes[0]?.id > 1)
            || total > group.filter((entry) => entry.ordinal).length,
        });
      }
      if (text.key) output.push({ ...text, type: 'text', final: text.key === finalKey,
        active: !completed && text.key === finalKey });
      previous = text;
    }
    return output;
  }

  function normalizeAlert(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = clean(raw.label).slice(0, 240);
    if (!label) return null;
    return {
      code: clean(raw.code).slice(0, 64),
      severity: raw.severity === 'error' ? 'error' : 'warning',
      label,
    };
  }

  function patchAlert(stream, payload) {
    const next = normalizeAlert(payload?.runawayAlert);
    if (!next) return {};
    if (stream?.runawayAlert?.severity === 'error' && next.severity !== 'error') return {};
    return { runawayAlert: next };
  }

  function mergeAlerts(parts) {
    if (!Array.isArray(parts)) return {};
    let chosen = null;
    for (const part of parts) {
      const candidate = normalizeAlert(part?.runawayAlert);
      if (!candidate) continue;
      if (!chosen || candidate.severity === 'error' || chosen.severity !== 'error') chosen = candidate;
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

  function updateGroup(card, part, { groupTitle, appendInline, describeTool }) {
    const { disclosure, label, list, current, omitted, syncPanel, nodes } = card._process;
    const title = groupTitle(part.total);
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
    banner.classList.toggle('is-error', alert.severity === 'error');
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
    for (const part of parts(stream, options)) {
      let node = nodes.get(part.key);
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
      else updateGroup(node, part, options);
    }
    for (const node of nodes.values()) {
      if (node.dataset.timelinePart === 'tool_group') node.remove();
    }
    updateAlert(timeline, stream.runawayAlert);
  }

  window.LiveStreamTimeline = Object.freeze({
    recordText, noteFromHint, parts, textRecords, textKey, update, isAlertEcho, normalizeAlert, patchAlert, mergeAlerts,
  });
})();
