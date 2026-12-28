'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const ACTIVE_WO_STATUSES = new Set([
  'running', 'queued', 'queued_blocked', 'preparing', 'retrying', 'reworking', 'verifying',
]);
const ATTENTION_WO_STATUSES = new Set([
  'failed', 'blocked', 'timed_out', 'offline', 'error', 'waiting', 'escalated',
]);
const QUIET_WO_STATUSES = new Set(['skipped', 'stopped', 'cancelled', 'canceled']);

const QUIET_REPLY_RE = /^(?:\[\s*)?(?:heartbeat_ok|\(no output\)|no output|no_action|no_op|noop|skipped|ok|\(无输出\)|无输出|无变化|无需操作|一切正常)(?:\s*\])?[.。!！]*$/i;

const FILLER_OPENER_RE = /^(?:(?:好的|好滴|收到|明白|了解|没问题|先说结论|结论|简短汇报|简要说明|汇报一下|顺便说一下|提醒一下|更新一下|总结一下|heads\s+up|quick\s+update|tl;?dr|summary|note|sure|got\s+it|okay|ok|update|fyi|short\s+answer|bottom\s+line)\s*(?:[，,：:！!。—-]+\s*|\s+))+/i;

const SELF_CORRECTION_RE = /^[^。！？.!?\n]{0,80}(?:[，,\s—-]+(?:wait|actually|sorry|correction|i\s+mean|等等|不对|更正|其实是|确切地说|说错了)[，,：:\s]+)+/i;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseTodayRange(date, days = 1, tzOffsetMin = 0, now = Date.now()) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const rawTz = tzOffsetMin === undefined || tzOffsetMin === null || tzOffsetMin === '' ? 0 : Number(tzOffsetMin);
  if (!Number.isFinite(rawTz) || rawTz < -840 || rawTz > 840) {
    throw new RangeError('Invalid tz offset minutes (expected -840..840).');
  }
  const offsetMin = Math.trunc(rawTz);

  const rawDays = days === undefined || days === null || days === '' ? 1 : Number(days);
  if (!Number.isFinite(rawDays)) {
    throw new RangeError('Invalid days (expected 1..31).');
  }
  const clampedDays = Math.min(31, Math.max(1, Math.floor(rawDays)));

  let year;
  let month;
  let day;
  if (date === undefined || date === null || String(date).trim() === '') {
    const localNow = new Date(nowMs + offsetMin * 60_000);
    year = localNow.getUTCFullYear();
    month = localNow.getUTCMonth() + 1;
    day = localNow.getUTCDate();
  } else {
    const m = DATE_RE.exec(String(date).trim());
    if (!m) throw new RangeError('Invalid date format (expected YYYY-MM-DD).');
    year = Number(m[1]);
    month = Number(m[2]);
    day = Number(m[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year
      || probe.getUTCMonth() !== month - 1
      || probe.getUTCDate() !== day
    ) {
      throw new RangeError('Invalid calendar date.');
    }
  }

  // Client wall-clock midnight for `date + 1 day` expressed in UTC epoch ms.
  const to = Date.UTC(year, month - 1, day + 1) - offsetMin * 60_000;
  const from = to - clampedDays * DAY_MS;

  return {
    date: `${year}-${pad2(month)}-${pad2(day)}`,
    days: clampedDays,
    tzOffsetMin: offsetMin,
    from,
    to,
    now: nowMs,
  };
}

function normalizeCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s*_`~#>\[\]()（）【】「」：:，,。.!！?？-]+/g, '')
    .trim();
}

function stripInlineMarkdown(line) {
  return String(line || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s),.;:!?])/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s),.;:!?])/g, '$1$2');
}

function clipText(text, maxLen) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 1 ? Math.floor(Number(maxLen)) : 200;
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  const slice = s.slice(0, limit - 1);
  // Clip on a clean space/punctuation boundary when available in the final 25% of the window.
  const boundary = slice.search(/[\s,，。；;、](?=[^\s,，。；;、]*$)/);
  const clipped = boundary >= Math.floor(limit * 0.72) ? slice.slice(0, boundary) : slice;
  return `${clipped.replace(/[\s,，:：;；—-]+$/, '')}…`;
}

function gist(text, skipTitle = '', maxLen = 200) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const withoutFences = text.replace(/\r\n?/g, '\n').replace(/```[\s\S]*?```/g, ' ');
  const normalizedTitle = normalizeCompare(skipTitle);

  const rawLines = withoutFences.split('\n');
  const candidates = [];
  for (const rawLine of rawLines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    line = line.replace(/^#{1,6}\s+/, '');
    line = line.replace(/^>+\s*/, '');
    line = line.replace(/^(?:[-*+•]|\d+[.)])\s+/, '');
    line = stripInlineMarkdown(line).replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (normalizedTitle && normalizeCompare(line) === normalizedTitle) continue;
    // Skip bare lead-in colon lines (e.g. "以下是改动：" or "Summary:") when more lines follow.
    if (/[:：]$/.test(line) && line.length <= 48) {
      candidates.push({ line, isLeadIn: true });
    } else {
      candidates.push({ line, isLeadIn: false });
    }
  }

  const substantive = candidates.filter((entry) => !entry.isLeadIn).map((entry) => entry.line);
  const chosenLines = substantive.length > 0 ? substantive : candidates.map((entry) => entry.line);
  if (chosenLines.length === 0) return '';

  let joined = chosenLines.join(' ').replace(/\s+/g, ' ').trim();
  // Strip stacked Chinese/English conversational openers.
  for (let i = 0; i < 3; i += 1) {
    const next = joined.replace(FILLER_OPENER_RE, '').trim();
    if (next === joined || !next) break;
    joined = next;
  }
  // Trim short aborted self-corrections so the corrected clause leads.
  const corrected = joined.replace(SELF_CORRECTION_RE, '').trim();
  if (corrected.length >= 6) {
    joined = corrected;
  }
  // Re-strip lead-in filler if revealed after self-correction.
  const finalClean = joined.replace(FILLER_OPENER_RE, '').replace(/\s+/g, ' ').trim();
  return clipText(finalClean || joined, maxLen);
}

function readFailure(errorText) {
  const raw = String(errorText || '').trim();
  if (!raw) return { kind: '', retries: 0, reason: '' };

  let retries = 0;
  const retryPatterns = [
    /(?:after|with)\s+(\d{1,3})\s+retr(?:y|ies)/i,
    /retried\s+(\d{1,3})\s+times?/i,
    /(\d{1,3})\s+retr(?:y|ies)/i,
    /attempt\s+(\d{1,3})\s*(?:\/\s*\d{1,3}|of\s+\d{1,3})/i,
    /重试\s*(\d{1,3})\s*次/,
  ];
  for (const re of retryPatterns) {
    const match = re.exec(raw);
    if (match) {
      retries = Math.max(0, Number(match[1]) || 0);
      break;
    }
  }

  let kind = '';
  if (/insufficient_quota|quota|credit|billing|budget[\s_-]?(?:exhaust|exceed|limit)|(?:usage|spend(?:ing)?|monthly|token)[\s_-]?limit|exceeded\s+(?:your\s+)?(?:current\s+)?(?:quota|billing|credit|budget|usage|spending)\b|配额|额度耗尽|余额不足/i.test(raw)) {
    kind = 'quota';
  } else if (/rate[\s_-]?limit|too many requests|\b429\b|throttl|限流|请求过于频繁/i.test(raw)) {
    kind = 'rateLimit';
  } else if (/unauthori[sz]ed|forbidden|\b401\b|\b403\b|invalid[\s_-]?token|expired[\s_-]?token|auth(?:entication)?[\s_-]?(?:failed|required|error)|login required|认证失败|权限不足|登录过期|未授权/i.test(raw)) {
    kind = 'auth';
  } else if (/overload(?:ed)?|\b529\b|\b503\b|service unavailable|capacity|over\s*capacity|过载|服务繁忙|服务不可用/i.test(raw)) {
    kind = 'overloaded';
  } else if (/econnrefused|econnreset|etimedout|enotfound|fetch failed|network|socket|timed?\s*out|timeout|dns|连接失败|网络异常|超时/i.test(raw)) {
    kind = 'network';
  }

  const firstLine = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !/^at\s+\S+/.test(line)) || raw;

  const cleaned = firstLine
    .replace(/^(?:(?:Error|TypeError|FetchError|HTTPError|APIError|WARN|ERROR)\s*:\s*)+/i, '')
    .replace(/\s*\((?:after|with)\s+\d{1,3}\s+retr(?:y|ies)\)\s*$/i, '')
    .replace(/\s*(?:after|with)\s+\d{1,3}\s+retr(?:y|ies)\.?$/i, '')
    .replace(/\s*（?重试\s*\d{1,3}\s*次）?$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    kind,
    retries,
    reason: clipText(cleaned || firstLine, 160),
  };
}

function isQuietReply(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  return QUIET_REPLY_RE.test(s);
}

function parseTimestampMs(...values) {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && val.trim()) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

function extractWorkOrderErrorText(order) {
  if (!order || typeof order !== 'object') return '';
  const parts = [];
  if (order.error) parts.push(String(order.error));
  if (order.escalationMeta?.whyNotSelfHealable) parts.push(String(order.escalationMeta.whyNotSelfHealable));
  if (order.escalationMeta?.summary) parts.push(String(order.escalationMeta.summary));
  if (order.triageReason) parts.push(String(order.triageReason));
  if (order.verificationSummary && ['failed', 'blocked', 'escalated'].includes(order.verificationStatus)) {
    parts.push(String(order.verificationSummary));
  }
  if (order.nodes && typeof order.nodes === 'object') {
    for (const node of Object.values(order.nodes)) {
      if (!node || typeof node !== 'object') continue;
      if (node.error) parts.push(String(node.error));
      else if (node.reason && ATTENTION_WO_STATUSES.has(String(node.status || '').toLowerCase())) {
        parts.push(String(node.reason));
      }
    }
  }
  return parts.filter(Boolean).join(' — ');
}

function extractWorkOrderSummaryText(order) {
  if (!order || typeof order !== 'object') return '';
  const direct = order.resultSummary
    || order.resultPreview
    || order.summary?.text
    || (typeof order.summary === 'string' ? order.summary : '')
    || order.verificationSummary
    || order.deliverySummary;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (order.nodes && typeof order.nodes === 'object') {
    for (const node of Object.values(order.nodes)) {
      if (!node || typeof node !== 'object') continue;
      const preview = node.latestAppendPreview || node.resultPreview;
      if (typeof preview === 'string' && preview.trim()) return preview;
    }
  }
  if (Array.isArray(order.targets)) {
    for (const target of order.targets) {
      if (target && typeof target.summary === 'string' && target.summary.trim()) return target.summary;
    }
  }
  return String(order.prompt || '');
}

function buildTodayDigest({
  sessions = [],
  workOrders = [],
  approvals = [],
  range,
} = {}) {
  const effectiveRange = range && Number.isFinite(range.from) && Number.isFinite(range.to)
    ? range
    : parseTodayRange(undefined, 1, 0, Date.now());
  const inRange = (ts) => ts >= effectiveRange.from && ts < effectiveRange.to;

  const attention = [];
  const items = [];
  const quiet = [];
  const running = [];
  const seenAttention = new Set();
  const seenRunning = new Set();
  const seenItems = new Set();
  const seenQuiet = new Set();

  // 1. Explicit pending approvals / asks
  for (const app of (Array.isArray(approvals) ? approvals : [])) {
    if (!app || typeof app !== 'object') continue;
    const id = String(app.id || app.approvalId || `approval:${app.workOrderId || app.sessionId || attention.length}`);
    if (seenAttention.has(id)) continue;
    seenAttention.add(id);
    const updatedAtMs = parseTimestampMs(app.updatedAt, app.createdAt, effectiveRange.now);
    const title = String(app.title || app.sessionTitle || '待确认操作').trim();
    const rawReason = String(app.summary || app.reason || app.message || '');
    attention.push({
      id,
      kind: 'approval',
      sessionId: String(app.sessionId || app.roomId || ''),
      ...(app.roomId ? { roomId: String(app.roomId) } : {}),
      ...(app.workOrderId ? { workOrderId: String(app.workOrderId) } : {}),
      ...(app.hostId ? { hostId: String(app.hostId) } : {}),
      title,
      summary: gist(rawReason, title) || '等待你的确认或审批',
      status: String(app.status || 'pending_approval'),
      updatedAt: new Date(updatedAtMs).toISOString(),
      _sortMs: updatedAtMs,
      ...(app.error ? { failure: readFailure(app.error) } : {}),
    });
  }

  // 2. Work orders
  const attentionWorkOrderIds = new Set();
  for (const wo of (Array.isArray(workOrders) ? workOrders : [])) {
    if (!wo || typeof wo !== 'object') continue;
    if (wo.supersededBy) continue;
    const woId = String(wo.workOrderId || wo.id || '');
    const roomId = String(wo.roomId || wo.sessionId || '');
    const status = String(wo.status || '').toLowerCase();
    const vStatus = String(wo.verificationStatus || '').toLowerCase();
    const updatedAtMs = parseTimestampMs(wo.updatedAt, wo.completedAt, wo.createdAt);
    const title = String(wo.title || wo.workspaceTitle || woId || '派单任务').trim();
    const hostId = String(wo.hostId || (Array.isArray(wo.targetHostIds) ? wo.targetHostIds[0] : '') || '');
    const entryId = `wo:${roomId}:${woId}`;

    const hasPendingApproval = Boolean(
      wo.pendingHumanApproval === true
      || wo.pendingApproval === true
      || (Array.isArray(wo.humanDecisions) && wo.humanDecisions.some((d) => d && d.status === 'pending'))
      || wo.escalationTier === 'needs_human_decision',
    );
    const isFailedOrBlocked = !wo.humanResolvedAt && !wo.stoppedAt && (
      ATTENTION_WO_STATUSES.has(status)
      || ['failed', 'blocked', 'escalated'].includes(vStatus)
      || ['failed', 'dispatch_failed', 'inconclusive'].includes(String(wo.mergeState?.status || '').toLowerCase())
    );
    const isActive = !wo.stoppedAt && (
      ACTIVE_WO_STATUSES.has(status)
      || ['running', 'verifying'].includes(vStatus)
    );

    if (isActive && !seenRunning.has(entryId)) {
      seenRunning.add(entryId);
      running.push({
        id: entryId,
        kind: 'work_order',
        sessionId: roomId,
        roomId,
        workOrderId: woId,
        ...(hostId ? { hostId } : {}),
        title,
        summary: gist(extractWorkOrderSummaryText(wo), title) || '正在执行中',
        status: status || 'running',
        updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : new Date(effectiveRange.now).toISOString(),
        _sortMs: updatedAtMs || effectiveRange.now,
      });
    }

    if (hasPendingApproval || (isFailedOrBlocked && (inRange(updatedAtMs) || !wo.humanResolvedAt))) {
      // Only surface unresolved historical failures from within window unless explicitly pending human approval.
      if (!hasPendingApproval && updatedAtMs && !inRange(updatedAtMs)) {
        continue;
      }
      if (!seenAttention.has(entryId)) {
        seenAttention.add(entryId);
        attentionWorkOrderIds.add(entryId);
        const errText = extractWorkOrderErrorText(wo);
        const failure = errText ? readFailure(errText) : { kind: '', retries: 0, reason: '' };
        const fallbackSummary = hasPendingApproval
          ? '等待人工审批或决策'
          : (failure.reason || gist(extractWorkOrderSummaryText(wo), title) || `状态：${status || vStatus || '异常'}`);
        attention.push({
          id: entryId,
          kind: 'work_order',
          sessionId: roomId,
          roomId,
          workOrderId: woId,
          ...(hostId ? { hostId } : {}),
          title,
          summary: gist(fallbackSummary, title) || fallbackSummary,
          status: hasPendingApproval ? 'pending_approval' : (status || vStatus || 'failed'),
          updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : new Date(effectiveRange.now).toISOString(),
          _sortMs: updatedAtMs || effectiveRange.now,
          ...(failure.kind || failure.reason || failure.retries ? { failure } : {}),
        });
      }
      continue;
    }

    if (!updatedAtMs || !inRange(updatedAtMs)) continue;
    if (isActive) continue;

    const rawSummary = extractWorkOrderSummaryText(wo);
    const isQuiet = QUIET_WO_STATUSES.has(status) || Boolean(wo.stoppedAt) || isQuietReply(rawSummary);
    if (isQuiet) {
      if (!seenQuiet.has(entryId)) {
        seenQuiet.add(entryId);
        quiet.push({
          id: entryId,
          kind: 'work_order',
          sessionId: roomId,
          roomId,
          workOrderId: woId,
          ...(hostId ? { hostId } : {}),
          title,
          summary: QUIET_WO_STATUSES.has(status) || wo.stoppedAt ? '已跳过或手动停止' : '静默巡检无异常',
          status: status || 'quiet',
          updatedAt: new Date(updatedAtMs).toISOString(),
          _sortMs: updatedAtMs,
        });
      }
      continue;
    }

    if (!seenItems.has(entryId) && !attentionWorkOrderIds.has(entryId)) {
      seenItems.add(entryId);
      items.push({
        id: entryId,
        kind: 'work_order',
        sessionId: roomId,
        roomId,
        workOrderId: woId,
        ...(hostId ? { hostId } : {}),
        title,
        summary: gist(rawSummary, title) || '已完成',
        status: status || 'completed',
        updatedAt: new Date(updatedAtMs).toISOString(),
        _sortMs: updatedAtMs,
      });
    }
  }

  // 3. Sessions
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    if (!s || typeof s !== 'object') continue;
    const sessionId = String(s.sessionId || '');
    if (!sessionId) continue;
    const entryId = `session:${sessionId}`;
    const updatedAtMs = parseTimestampMs(s.updatedAt, s.createdAt);
    const title = String(s.title || '新对话').trim();
    const preview = String(s.lastMessagePreview || s.summary || '');
    const isBusy = Boolean(s.busy === true || Number(s.activeTurnCount || 0) > 0);
    const sStatus = String(s.status || '').toLowerCase();
    const needsAttention = Boolean(
      s.pendingApproval === true
      || s.pendingQuestion === true
      || s.needsAttention === true
      || ['failed', 'error', 'blocked', 'waiting'].includes(sStatus),
    );

    if (isBusy && !seenRunning.has(entryId)) {
      seenRunning.add(entryId);
      running.push({
        id: entryId,
        kind: 'session',
        sessionId,
        ...(s.hostId ? { hostId: String(s.hostId) } : {}),
        title,
        summary: gist(preview, title) || '正在运行',
        status: 'running',
        updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : new Date(effectiveRange.now).toISOString(),
        _sortMs: updatedAtMs || effectiveRange.now,
      });
    }

    if (needsAttention && (!updatedAtMs || inRange(updatedAtMs) || s.pendingApproval || s.pendingQuestion)) {
      if (!seenAttention.has(entryId)) {
        seenAttention.add(entryId);
        const errText = String(s.lastError || s.error || '');
        const failure = errText ? readFailure(errText) : { kind: '', retries: 0, reason: '' };
        attention.push({
          id: entryId,
          kind: 'session',
          sessionId,
          ...(s.hostId ? { hostId: String(s.hostId) } : {}),
          title,
          summary: failure.reason || gist(preview, title) || (s.pendingApproval ? '待确认审批' : '需要你的关注'),
          status: s.pendingApproval ? 'pending_approval' : (s.pendingQuestion ? 'pending_question' : (sStatus || 'attention')),
          updatedAt: updatedAtMs ? new Date(updatedAtMs).toISOString() : new Date(effectiveRange.now).toISOString(),
          _sortMs: updatedAtMs || effectiveRange.now,
          ...(failure.kind || failure.reason || failure.retries ? { failure } : {}),
        });
      }
      continue;
    }

    if (!updatedAtMs || !inRange(updatedAtMs)) continue;
    if (isBusy) continue;

    const isQuiet = preview.trim()
      ? isQuietReply(preview)
      : !(Number(s.messageCount || 0) > 0 && title && title !== '新对话');
    if (isQuiet) {
      if (!seenQuiet.has(entryId)) {
        seenQuiet.add(entryId);
        quiet.push({
          id: entryId,
          kind: 'session',
          sessionId,
          ...(s.hostId ? { hostId: String(s.hostId) } : {}),
          title,
          summary: preview.trim() ? '静默巡检无异常' : '暂无新输出',
          status: 'quiet',
          updatedAt: new Date(updatedAtMs).toISOString(),
          _sortMs: updatedAtMs,
        });
      }
      continue;
    }

    if (!seenItems.has(entryId)) {
      seenItems.add(entryId);
      items.push({
        id: entryId,
        kind: 'session',
        sessionId,
        ...(s.hostId ? { hostId: String(s.hostId) } : {}),
        title,
        summary: gist(preview, title) || title,
        status: sStatus || 'active',
        updatedAt: new Date(updatedAtMs).toISOString(),
        _sortMs: updatedAtMs,
      });
    }
  }

  const sortAndStrip = (list) => list
    .sort((a, b) => (b._sortMs - a._sortMs) || String(a.id).localeCompare(String(b.id)))
    .map(({ _sortMs, ...rest }) => rest);

  return {
    attention: sortAndStrip(attention),
    items: sortAndStrip(items),
    quiet: sortAndStrip(quiet),
    running: sortAndStrip(running),
  };
}

module.exports = {
  parseTodayRange,
  gist,
  readFailure,
  isQuietReply,
  buildTodayDigest,
};
