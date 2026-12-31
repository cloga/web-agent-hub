(function (root) {
  'use strict';

  const TABS = [
    ['needs_decision', '待你拍板', 'needsDecision'],
    ['in_flight', '自动推进中', 'inFlight'],
    ['completed_digest', '静默验收摘要', 'completedDigest'],
  ];
  const STATUS = {
    running: '执行中', queued: '排队中', queued_blocked: '依赖排队中', preparing: '准备中', retrying: '重试中',
    pending_verification: '待并行验收', verifying: '并行验收中', reworking: '自动返工中',
    pending_delivery: '待新交付', verified: '验收通过', escalated: '需要拍板',
    rejected: '验收驳回', completed: '已交付 · 未验收', blocked: '执行阻塞', failed: '执行失败',
    stopped: '已停止', cancelled: '已取消', canceled: '已取消', timed_out: '执行超时', offline: '节点离线',
    done: '已交付 · 未验收', partial: '部分交付', error: '执行失败',
  };
  const REVIEW_RESULTS = new Map([
    ['verified', '验收通过'], ['rejected', '暂未通过验收'], ['escalated', '已升级处理'],
    ['needs_lead_triage', '转入系统排查'], ['stopped', '验收已停止'],
  ]);
  const PR_PHASE_LABELS = Object.freeze({ review: 'Review', merging: 'Merging', settled: 'Settled', ci_failed: 'CI Failed' });

  const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i;
  const COMMIT = /^[a-f0-9]{7,40}$/i;
  const PR_URL = /^https:\/\/(?:github\.com\/[a-z0-9-]+\/[\w.-]+\/pull\/|(?:dev\.azure\.com\/(?:[\w.-]|%20)+|[a-z0-9-]+\.visualstudio\.com(?:\/DefaultCollection)?)\/(?:[\w.-]|%20)+\/_git\/(?:[\w.-]|%20)+\/pullrequest\/)([1-9]\d*)\/?$/i;
  const RELEASE_STAGES = [
    ['merged', '合并', { confirmed: '已合并', not_applicable: '不适用', pending: '待合并', unconfirmed: '未确认' }],
    ['deployed', '部署', { confirmed: '已部署', not_applicable: '不适用', pending: '待部署', unconfirmed: '未确认' }],
    ['hostUpdated', '宿主更新', { confirmed: '已更新', not_applicable: '无需更新', pending: '待更新', unconfirmed: '未确认' }],
  ];
  const VALID_RELEASE_STATUSES = new Set(['confirmed', 'not_applicable', 'pending', 'unconfirmed']);

  function releaseStagesFor(order) {
    const source = (order && (order.releaseStatus || order.releaseEvidence || order.deliveryEvidence)) || {};
    return RELEASE_STAGES.map(([key, title, labels]) => {
      const entry = source[key] && typeof source[key] === 'object' ? source[key] : {};
      const status = VALID_RELEASE_STATUSES.has(entry.status) ? entry.status : 'unconfirmed';
      const detailParts = [];
      if (status === 'confirmed') {
        if (key === 'merged' && Number.isSafeInteger(Number(entry.prNumber)) && Number(entry.prNumber) > 0) {
          detailParts.push(`PR #${Number(entry.prNumber)}`);
        }
        const version = String(entry.version || entry.manifestVersion || entry.hostVersion || '').trim();
        if (/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
          detailParts.push(`v${version.replace(/^v/, '')}`);
        }
        const sha = String(entry.sha || entry.commit || entry.manifestCommit || '').trim();
        if (/^[0-9a-f]{7,64}$/i.test(sha)) {
          detailParts.push(sha.slice(0, 7));
        }
      }
      const suffix = detailParts.length ? ` (${detailParts.join(' · ')})` : '';
      const plainLabel = `${title}：${labels[status]}`;
      return { key, status, plainLabel, label: plainLabel + suffix };
    });
  }
  const BRIEFS = {
    timeout_retry: ['执行中断 · 待重派', '执行已中断，交付情况仍需重新核对。', '这次执行无法直接自动续跑，需要你决定一键继续、拆小重派还是取消。', '建议：点「一键继续」直接续跑，或去聊天拆单；不再需要则关闭。', 'chat_retry'],
    auth_or_credential: ['需你登录/给凭据', '执行遇到了登录或凭据门槛，暂时无法继续。', '登录、双重验证或提供新凭据必须由你本人完成。', '建议：在对应节点完成登录或安全配置后点「我已完成登录，重检」；不要在聊天中发送凭据。', 'recheck'],
    approval_or_choice: ['需你选方案/审批', '任务已停在需要你确认的审批或方案选择处。', '这一步涉及你的授权或方向选择，不能由执行者代你决定。', '建议：确认授权范围后批准，或写一句意见调整；不再需要则关闭。', 'approve'],
    circuit_breaker: ['2次验收未过', '任务已连续两次未通过验收，自动返工已暂停。', '继续原样重试可能反复失败，需要你给出新的方向或决定放弃。', '建议：写一句具体方向重做，或放弃并关闭。', 'reject_rework'],
    host_offline: ['节点失联', '执行节点暂时无法连接，任务无法继续。', '平台无法代你恢复这台设备的网络或运行状态。', '建议：恢复节点在线后点「一键继续」自动重检续跑；不再需要则关闭。', 'chat_retry'],
    manual_review: ['自愈已尽 · 待定方向', '任务在现有权限内尝试恢复后仍未完成。', '自动恢复路径已用尽，需要你决定下一步方向。', '建议：写一句具体方向重做，或放弃并关闭。', 'reject_rework'],
  };

  function briefFor(order) {
    const category = order.escalationMeta?.blockerCategory;
    const reworkBlocked = order.verificationStatus === 'escalated'
      && (order.escalationMeta?.reworkFailed === true
        || (order.verificationAlertPending === true && Number(order.verificationAttempts) < 2));
    const kind = order.pendingHumanApproval || ['l3_human_approval', 'cost_or_cloud_resource', 'product_or_safety_policy'].includes(category) ? 'approval_or_choice'
      : ['interactive_auth', 'new_secret_or_credential'].includes(category) ? 'auth_or_credential'
        : category === 'host_offline_unreachable' ? 'host_offline'
          : reworkBlocked ? 'timeout_retry'
            : category === 'autonomy_budget_exhausted' || (order.verificationStatus === 'escalated' && order.verificationAttempts >= 2) || order.prPhase === 'ci_failed' ? 'circuit_breaker'
              : category === 'self_heal_exhausted' ? 'manual_review'
                : ['failed', 'blocked', 'timed_out', 'error'].includes(order.status) ? 'timeout_retry' : 'manual_review';
    const provided = order.decisionBrief;
    if (provided && Object.hasOwn(BRIEFS, provided.decisionKind)) {
      const fields = ['badgeLabel', 'whatHappened', 'whyNeedYou', 'whatToDo'];
      const cleaned = Object.fromEntries(fields.map((field) => [field, excerpt(provided[field], 600)]));
      if (fields.every((field) => cleaned[field]) && ['chat_retry', 'recheck', 'approve', 'reject_rework'].includes(provided.recommendedAction)) {
        return { decisionKind: provided.decisionKind, ...cleaned, recommendedAction: provided.recommendedAction };
      }
    }
    let [badgeLabel, whatHappened, whyNeedYou, whatToDo, action] = BRIEFS[kind];
    if (kind === 'timeout_retry' && /timed?\s*out|timeout|超时|2400s/i.test(`${order.status} ${order.error || ''}`)) {
      badgeLabel = '执行超时 · 待重派';
      whatHappened = '执行因超时中断，已有交付仍需重新核对。';
    }
    if (kind === 'timeout_retry' && reworkBlocked) {
      whatHappened = '自动返工无法启动，执行已中断，已有交付仍需重新核对。';
    }
    if (kind === 'approval_or_choice' && !order.pendingHumanApproval) {
      whatToDo = '建议：写一句意见明确方案或授权范围；不再需要则关闭。';
    }
    const reason = excerpt(order.escalationMeta?.whyNotSelfHealable) || excerpt(order.triageReason) || excerpt(order.error);
    const findings = order.latestReview?.blockingFindings;
    const riskActions = Array.isArray(order.detectedHighRiskActions)
      ? order.detectedHighRiskActions.slice(0, 5).map((action) => excerpt(action, 72)).filter(Boolean) : [];
    if (kind === 'approval_or_choice') {
      const pr = order.deliverySummary?.prNumber;
      if (order.pendingHumanApproval && Number.isSafeInteger(pr) && pr > 0) whatHappened = `PR #${pr} 等待人工批准。`;
      if (riskActions.length) whyNeedYou = `需确认的高风险操作：${riskActions.join('、')}。`;
    } else if (kind === 'circuit_breaker') {
      whyNeedYou = excerpt(findings?.[0]?.message) || excerpt(order.verificationEvidence) || whyNeedYou;
    }
    return {
      decisionKind: kind, badgeLabel, whatHappened, whyNeedYou: [reason, reason && !riskActions.length ? '' : whyNeedYou].filter(Boolean).join(' '), whatToDo,
      recommendedAction: kind === 'approval_or_choice' && !order.pendingHumanApproval ? 'reject_rework' : action,
    };
  }

  function inboxOrders(orders) {
    return orders.filter((order) => !/^(?:legacy_sm_verify_|sm_verify_)/.test(order.workOrderId || '')
      && order.recoveredFromSession !== true).map((order) => {
      const active = ['running', 'queued', 'queued_blocked', 'preparing', 'retrying'].includes(order.status)
        || order.verificationReworkPending
        || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus);
      if (!active && (order.humanResolvedAt || order.autoArchivedReason)) return { ...order, bucket: 'completed_digest' };
      if (order.triageState === 'needs_lead_triage' && !order.pendingHumanApproval && !order.stoppedAt
        && !order.supersededBy && !['verified', 'stopped'].includes(order.verificationStatus)) {
        return { ...order, bucket: 'in_flight' };
      }
      return order;
    });
  }

  function countsFor(input) {
    const orders = inboxOrders(input);
    const counts = { needsDecision: 0, inFlight: 0, completedDigest: 0, total: orders.length };
    for (const order of orders) {
      const tab = TABS.find(([key]) => key === order.bucket);
      if (tab) counts[tab[2]]++;
    }
    return counts;
  }

  const BULK_BATCH_LIMIT = 100;

  function cleanupSummaryFor(input, batchLimit = BULK_BATCH_LIMIT) {
    const orders = inboxOrders(Array.isArray(input) ? input : []);
    let eligibleCount = 0, needsDecision = 0, inFlight = 0, escalatedProtected = 0, alreadyArchived = 0, otherCompleted = 0;
    for (const order of orders) {
      if (order.staleEligible === true && !order.humanResolvedAt) { eligibleCount += 1; continue; }
      const protectedEsc = order.verificationStatus === 'escalated' && Number(order.verificationAttempts) >= 2;
      if (order.humanResolvedAt) alreadyArchived += 1;
      else if (order.bucket === 'needs_decision') { needsDecision += 1; if (protectedEsc) escalatedProtected += 1; }
      else if (order.bucket === 'in_flight') inFlight += 1;
      else { if (protectedEsc) escalatedProtected += 1; otherCompleted += 1; }
    }
    return {
      batchLimit, eligibleCount, batchCount: Math.min(eligibleCount, batchLimit),
      excludedSummary: { total: needsDecision + inFlight + alreadyArchived + otherCompleted, needsDecision, inFlight, escalatedProtected, alreadyArchived, otherCompleted },
    };
  }

  function formatExcludedReasons(excluded) {
    if (!excluded || typeof excluded !== 'object') return '';
    const parts = [];
    if (excluded.needsDecision > 0) parts.push(`待人工拍板 ${excluded.needsDecision}`);
    if (excluded.inFlight > 0) parts.push(`活跃任务 ${excluded.inFlight}`);
    if (excluded.alreadyArchived > 0) parts.push(`已归档 ${excluded.alreadyArchived}`);
    if (excluded.otherCompleted > 0) parts.push(`已验收/未过期终态 ${excluded.otherCompleted}`);
    if (excluded.escalatedProtected > 0) parts.push(`含多次验收升级保护 ${excluded.escalatedProtected}`);
    return parts.join('、');
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function excerpt(text, limit = 240) {
    if (typeof text !== 'string') return '';
    return text
      .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[redacted]')
      .replace(/\b(?:Bearer|Basic)[ \t]+[^\s"',;<>]+/gi, '[redacted]')
      .replace(/(\b[\w.-]*(?:token|password|secret|api[_-]?key|authorization|cookie|credential|signature|accountkey|sig)["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s"',;<>}&]+)/gim, '$1[redacted]')
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
      .replace(/https?:\/\/[^\s"'<>`)\]]+/gi, (url) => {
        const base = url.split(/[?#]/, 1)[0];
        return /^https?:\/\/[^/]*@/i.test(base) ? '[redacted]' : base;
      })
      .replace(/\b(?:legacy_sm_verify_|sm_verify_|wo_)[\w-]+/gi, '')
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/`+/g, '').replace(/\s+/g, ' ').trim().slice(0, limit);
  }

  function prLink(delivery) {
    const url = delivery?.prUrl;
    const match = typeof url === 'string' && url.length <= 512 && PR_URL.exec(url);
    return match && Number(match[1]) === delivery.prNumber && !url.split('/').some((part) => part === '.' || part === '..') ? url : '';
  }

  function commitLink(repo, headSha) {
    return typeof repo === 'string' && REPO.test(repo) && !['.', '..'].includes(repo.split('/')[1]) && COMMIT.test(headSha)
      ? `https://github.com/${repo}/commit/${headSha}` : '';
  }

  function azurePrLink(delivery) {
    const url = prLink(delivery);
    return /\/pullrequest\/\d+\/?$/i.test(url) ? url : '';
  }

  function deliveryCommitLink(delivery) {
    const azure = azurePrLink(delivery);
    if (azure && COMMIT.test(delivery.headSha)) return azure.replace(/\/pullrequest\/\d+\/?$/i, `/commit/${delivery.headSha}`);
    return commitLink(delivery.repo, delivery.headSha);
  }

  function externalLink(url, text, className = '') {
    const link = element('a', className, text);
    link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    return link;
  }

  function reviewFindings(review) {
    if (!Array.isArray(review?.blockingFindings)) return null;
    const list = element('ul', 'inbox-blockers');
    for (const finding of review.blockingFindings.slice(0, 3)) {
      const message = excerpt(finding?.message, 320);
      if (!message || !['P0', 'P1'].includes(finding.severity)) continue;
      const item = element('li');
      item.append(element('strong', '', finding.severity), element('span', '', ` ${message.replace(/^(?:[-*]\s*)?\[?P[01]\]?\s*[:：]?\s*/i, '')}`));
      list.append(item);
    }
    return list.children.length ? list : null;
  }

  function statusStrip(order, key) {
    const row = element('div', 'inbox-status-strip');
    row.setAttribute('aria-label', '交付与审校状态');
    const add = (name, text, url = '', tone = '') => {
      const style = `inbox-status-chip${tone ? ` is-${tone}` : ''}`;
      const node = url ? externalLink(url, text, style) : element('span', style, text);
      if (url) node.dataset.inboxFocus = JSON.stringify([key, name]);
      row.append(node);
    };
    const delivery = order.deliverySummary || {};
    if (Number.isSafeInteger(delivery.prNumber) && delivery.prNumber > 0) add('pr', `PR #${delivery.prNumber}`, prLink(delivery));
    const prPhase = typeof order.prPhase === 'string' && Object.hasOwn(PR_PHASE_LABELS, order.prPhase) ? order.prPhase : '';
    if (prPhase) {
      const phaseChip = element('span', `inbox-status-chip inbox-pr-phase is-phase-${prPhase}${prPhase === 'ci_failed' ? ' is-attention' : ''}`, PR_PHASE_LABELS[prPhase]);
      phaseChip.dataset.prPhase = prPhase;
      row.append(phaseChip);
    }
    if (COMMIT.test(delivery.headSha)) add('commit', `Commit ${delivery.headSha.slice(0, 7)}`, deliveryCommitLink(delivery));
    if (['L1', 'L2', 'L3'].includes(delivery.riskTier)) {
      add('risk', delivery.riskTier + ((order.pendingHumanApproval || (delivery.requiresHumanApproval && !order.humanApprovedAt)) ? ' 需审批' : ''),
        '', delivery.riskTier === 'L3' ? 'attention' : '');
    }
    const { checksPassed, checksFailed, checksTotal } = delivery;
    if ([checksPassed, checksFailed, checksTotal].every((n) => Number.isSafeInteger(n) && n >= 0)
      && checksTotal > 0 && checksPassed + checksFailed <= checksTotal) {
      add('ci', checksFailed ? `CI ${checksFailed}/${checksTotal} 失败` : `CI ${checksPassed}/${checksTotal} 通过${checksPassed < checksTotal ? ' · 未全绿' : ''}`,
        '', checksFailed ? 'attention' : '');
    }
    const review = order.latestReview;
    const blocked = ['P0', 'P1'].filter((sev) => Number.isSafeInteger(review?.findingCounts?.[sev]) && review.findingCounts[sev] > 0)
      .map((sev) => `${review.findingCounts[sev]} 个 ${sev}`).join('、');
    if (blocked || REVIEW_RESULTS.has(review?.verdict)) {
      add('review', blocked ? `审校拦下 ${blocked}` : review.verdict === 'verified' ? '最近审校：通过' : `最近审校：${REVIEW_RESULTS.get(review.verdict)}`,
        '', blocked || review.verdict === 'rejected' ? 'attention' : '');
    }
    return row.children.length ? row : null;
  }

  function acceptanceOverview(order, brief, label, stages) {
    const evidence = order.verificationEvidence || '';
    const note = previewNotice(evidence, 2000);
    const quote = excerpt(evidence);
    const reviewReason = quote ? `留存说明：「${quote}」` : note;
    if (order.bucket === 'needs_decision') {
      return [brief.whatHappened, brief.whyNeedYou, brief.whatToDo];
    }

    if (order.bucket === 'in_flight') {
      if (order.triageState === 'needs_lead_triage' || triageIncomplete(order)) {
        const reason = excerpt(order.triageReason);
        return [triageIncomplete(order) ? '自动排查未完成，尚无验收结论。' : '系统正在排查，尚无验收结论。', reason ? `排查记录：「${reason}」` : '当前记录未说明具体原因。',
          '由系统查明原因；当前不需要你批准，也未确认会重跑。'];
      }
      if (order.verificationReworkPending || order.verificationStatus === 'reworking') {
        return [order.verificationReworkPending ? '返工待处理，尚未通过验收。' : '返工处理中，尚未通过验收。',
          '已有返工安排，但还没有新的验收结论。', '由执行方处理返工；当前不需要你拍板。'];
      }
      if (order.verificationStatus === 'pending_delivery') {
        return ['等待新的交付。', '这次交付还没有新的验收结论。', '由执行方处理；当前不需要你拍板。'];
      }
      if (['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)) {
        return [order.verificationStatus === 'verifying' ? '正在验收，尚无结论。' : '等待验收。',
          ['completed', 'done'].includes(order.status) ? '执行已结束，但这次交付还没有验收结论。' : '当前仍缺少本轮验收结论。',
          '由验收方核对；当前不需要你批准。'];
      }
      if (order.status === 'queued_blocked') {
        const permanent = order.dependencyState?.status === 'permanently_blocked';
        const depReason = excerpt(order.dependencyState?.reason);
        return [
          permanent ? '前置依赖永久阻塞，无法自动出队。' : '依赖排队中，前置满足后自动派发。',
          depReason || '当前正在等待前置工单、PR 合并或冲突域释放。',
          permanent ? '请取消排队或调整依赖。' : '系统会在前置满足后零 LLM 自动出队；也可按需取消或调整依赖。',
        ];
      }
      if (['running', 'queued', 'preparing', 'retrying'].includes(order.status)) {
        return [`${STATUS[order.status]}，尚未确认验收。`, '当前记录只确认了执行进度。',
          '由执行方处理；当前不需要你拍板。'];
      }
      return ['尚无可确认的当前结论。', '当前记录未说明推进到哪一步。', '暂无已确认的接手方或需要你处理的操作。'];
    }

    if (order.verificationStatus === 'stopped') {
      return ['验收已停止，未确认通过。', '本次验收未继续，不等于验收驳回。', '本单当前无需操作；可按需查阅留存记录。'];
    }
    if (order.humanResolvedAt || ['stale', 'superseded'].includes(order.autoArchivedReason) || order.supersededByWorkOrderId || order.supersededBy) {
      const verified = order.verificationStatus === 'verified';
      return [
        `${label}${verified ? '；已有验收通过记录。' : '；不代表验收通过。'}`,
        order.humanResolvedAt ? '有人工关闭记录。' : order.autoArchivedReason === 'stale'
          ? '这条历史异常已过期。' : '原任务已归档；其历史验收记录不代表接替任务的状态。',
        '本单无需操作；可按需查阅留存记录。',
      ];
    }
    if (order.verificationStatus === 'verified') {
      const [merged, deployed, host] = stages;
      const next = merged.status === 'pending' ? '发布环节待合并。'
        : deployed.status === 'pending' ? '发布环节待部署。'
          : deployed.status === 'unconfirmed' ? '如需确认是否上线，请看部署记录。'
            : host.status === 'pending' ? '发布环节仍待宿主更新。' : '验收环节无需操作。';
      return ['验收通过。', '通过记录只确认验收，不替代合并、部署或宿主更新证据。', next];
    }
    if (order.verificationStatus === 'rejected') {
      return ['暂未通过验收，不等于功能失败。', reviewReason || (evidence
        ? '台账未明确具体差异；下方可查阅留存说明。' : '未返回具体差异或缺项。'), '当前无待你处理的决定；后续安排未确认。'];
    }
    if (['completed', 'done'].includes(order.status)) {
      return ['执行已结束，未确认验收通过。', '完成记录不是验收或上线凭证。', '验收接手方和后续安排未确认；当前无待你处理的决定。'];
    }
    const outcome = Object.hasOwn(STATUS, order.status) ? `${STATUS[order.status]}，未确认验收通过。` : '当前结论未确认。';
    return [outcome, '当前没有可确认的验收通过记录。', '后续安排未确认；当前无待你处理的决定。'];
  }

  function evidenceLinks(order) {
    const anchors = element('div', 'inbox-anchors');
    const text = `${order.verificationEvidence || ''}\n${order.summary || ''}`;
    const urls = [...new Set(text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|commit\/[a-f0-9]{7,40}|actions\/runs\/\d+)/gi) || [])].slice(0, 4);
    const commit = order.deliverySummary ? deliveryCommitLink(order.deliverySummary)
      : commitLink(order.projectRepo, order.headSha);
    const pr = prLink(order.deliverySummary);
    if (commit) urls.unshift(commit);
    if (pr) urls.unshift(pr);
    for (const url of new Set(urls)) {
      if (url.split('/').some((part) => part === '.' || part === '..')) continue;
      const id = url.replace(/\/$/, '').split('/').at(-1);
      anchors.append(externalLink(url, /\/(?:pull|pullrequest)\//i.test(url) ? `拉取请求 #${id}`
        : url.includes('/commit/') ? `提交 ${id.slice(0, 7)}` : 'CI 运行记录'));
    }
    return anchors;
  }

  function reviewTime(entry) {
    const at = entry.at || entry.createdAt;
    return at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString('zh-CN') : '时间未记录';
  }

  function triageIncomplete(order) {
    return [order.status, order.verificationStatus, order.triageState].includes('lead_triage_incomplete');
  }

  function criteriaText(item) {
    return typeof item === 'string' ? item : item?.text || item?.description || item?.title || '';
  }

  function previewNotice(text, limit) {
    if (/(?:\[(?:truncated|(?:已)?截断)\]|【(?:已)?截断】)\s*$/i.test(text)) return '来源标明已截断，只能核对已显示的内容。';
    if (text.length >= limit) return '已达到留存长度，后续内容未确认。';
    return '';
  }

  class DecisionInbox {
    static createChatActions({
      api, serverQueue, isQueueSnapshot, getSessions, getExecutionMode, getActiveSession, getCurrentSuperMasterSession,
      isWritableSuperMasterSession, selectSession, closeLedger, promptInput, saveDraft, autoResizePrompt,
      syncComposerActionButtons, showTurnRailPreview, formatSyncNetworkError, chatLabel = 'Super Master',
    }) {
      function getTarget(order) {
        const sourceId = order.dispatchedBySuperMasterSessionId || order.roomId;
        const source = getSessions().find((session) => session.sessionId === sourceId);
        if (isWritableSuperMasterSession(source)) return source;
        const active = getActiveSession();
        return isWritableSuperMasterSession(active) ? active : getCurrentSuperMasterSession();
      }

      function requireTarget(order) {
        const target = getTarget(order);
        if (!target) throw new Error(`未找到可用的 ${chatLabel} 会话，请先打开该会话后重试。`);
        return target.sessionId;
      }

      async function selectChat(sessionId, failureTitle) {
        closeLedger({ restoreFocus: false });
        try {
          await selectSession(sessionId);
        } catch (error) {
          showTurnRailPreview(failureTitle, formatSyncNetworkError(error, '同步聊天失败，请重试。'), 4000, { tone: 'error' });
        }
      }

      return {
        async recheck(order, prompt) {
          const sessionId = requireTarget(order);
          // Let the durable queue drain immediately when idle, without relying on the browser's busy state.
          const snapshot = await serverQueue.append(sessionId, {
            prompt, deliveryMode: 'queue', executionMode: getExecutionMode(),
          }, async (payload) => {
            const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/turns`, {
              method: 'POST', body: JSON.stringify(payload),
            });
            if (result?.queued !== true || !isQueueSnapshot(result, sessionId)) {
              throw new Error('未收到有效的重检提交回执，请重试。');
            }
            return result;
          });
          serverQueue.accept(snapshot, sessionId);
          const writableTarget = getSessions().find((session) => session.sessionId === sessionId && isWritableSuperMasterSession(session))
            || getTarget(order);
          if (writableTarget) {
            await selectChat(writableTarget.sessionId, '重检已提交');
          } else {
            closeLedger();
            showTurnRailPreview('重检已提交', `未找到可打开的 ${chatLabel} 会话。`, 4000, { tone: 'error' });
          }
        },
        async chatRetry(order, prompt) {
          const sessionId = requireTarget(order);
          await selectChat(sessionId, `切换 ${chatLabel} 失败`);
          const active = getActiveSession();
          if (active?.sessionId !== sessionId) return;
          if (!isWritableSuperMasterSession(active)) {
            showTurnRailPreview(chatLabel, '该阶段已不可写，请打开当前会话后重试。', 4000, { tone: 'error' });
            return;
          }
          const existing = promptInput.value;
          promptInput.value = existing.trim() ? `${existing}\n\n${prompt}` : prompt;
          saveDraft(sessionId, promptInput.value);
          autoResizePrompt();
          syncComposerActionButtons();
          promptInput.focus();
        },
      };
    }

    constructor({ tabs, list, api, onUpdate, refresh, navigate, stop, chatRetry, recheck, openIssue,
      onBulkUpdate = (orders) => orders.forEach((order) => onUpdate(order)), onBulkSettled = () => {},
      confirm = (message) => root.confirm(message), getMemberId = () => '', renderMarkdown, copyText,
      allowBulk = true, tabIdPrefix = 'inbox' }) {
      Object.assign(this, { tabs, list, api, onUpdate, refresh, navigate, stop, chatRetry, recheck, openIssue, onBulkUpdate,
        onBulkSettled, confirm, getMemberId, renderMarkdown, copyText, allowBulk, tabIdPrefix });
      this.selected = '';
      this.bulkSelected = new Set();
      this.orders = [];
      this.drafts = new Map();
      this.pending = new Set();
      this.requests = new Map();
      this.messages = new Map();
      this.expanded = new Set();
      this.disclosures = new Map();
      this.previousNeeds = 0;
    }

    render(orders, { focusWorkOrderId = '' } = {}) {
      for (const [id, disclosure] of this.disclosures) this.saveDisclosure(id, disclosure);
      this.disclosures.clear();
      orders = inboxOrders(orders);
      this.orders = orders;
      for (const order of orders) {
        const pending = order.pendingHumanDecision;
        if (pending && pending.requestedByMemberId === this.getMemberId()) {
          const { requestedByMemberId, ...payload } = pending;
          const key = `${order.roomId}:${order.workOrderId}`;
          if (!this.requests.has(key)) this.requests.set(key, payload);
          if (!this.drafts.has(key)) this.drafts.set(key, { note: pending.note, rework: true });
        }
      }
      const counts = countsFor(orders);
      if (!this.selected || (counts.needsDecision > 0 && this.previousNeeds === 0)) {
        this.selected = counts.needsDecision ? 'needs_decision' : counts.inFlight ? 'in_flight' : 'completed_digest';
      }
      this.previousNeeds = counts.needsDecision;
      if (focusWorkOrderId) {
        this.selected = orders.find((order) => order.workOrderId === focusWorkOrderId)?.bucket || this.selected;
      }
      const focused = document.activeElement;
      const focusKey = focused?.dataset?.inboxFocus;
      const mayRestoreFocus = this.list.contains?.(focused);
      const selection = focused?.dataset?.inboxInput ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
      const scrollTop = this.renderedBucket === this.selected ? this.list.scrollTop : 0;
      const tableSelector = '.inbox-markdown .md-table-wrap';
      const tableScroll = new Map([...this.list.querySelectorAll(tableSelector)]
        .filter((node) => node.scrollLeft).map((node) => [node.dataset.inboxFocus, node.scrollLeft]));
      this.renderedBucket = this.selected;
      this.tabs.textContent = '';
      TABS.forEach(([key, label, countKey], index) => {
        const button = element('button', `sm-ledger-filter-btn inbox-tab is-${key}`);
        button.type = 'button';
        button.id = `${this.tabIdPrefix}-tab-${key}`;
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(this.selected === key));
        button.setAttribute('aria-controls', this.list.id);
        button.tabIndex = this.selected === key ? 0 : -1;
        if (this.selected === key) button.classList.add('is-active');
        button.append(element('span', 'inbox-tab-label', label), element('span', 'inbox-count', String(counts[countKey])));
        button.addEventListener('click', () => { this.selected = key; this.render(this.orders); });
        button.addEventListener('keydown', (event) => {
          const next = event.key === 'ArrowRight' ? (index + 1) % 3
            : event.key === 'ArrowLeft' ? (index + 2) % 3 : event.key === 'Home' ? 0 : event.key === 'End' ? 2 : -1;
          if (next < 0) return;
          event.preventDefault();
          this.selected = TABS[next][0];
          this.render(this.orders);
          this.tabs.children[next].focus();
        });
        this.tabs.append(button);
      });
      this.list.setAttribute('aria-labelledby', `${this.tabIdPrefix}-tab-${this.selected}`);
      this.list.textContent = '';
      const visible = orders.filter((order) => order.bucket === this.selected).sort((a, b) => (
        Number(Boolean(a.humanAckAt)) - Number(Boolean(b.humanAckAt))
        || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      ));
      const eligible = new Set(orders.filter((order) => this.canSelectDecision(order)).map((order) => order.workOrderId));
      for (const id of this.bulkSelected) {
        if (!eligible.has(id)) this.bulkSelected.delete(id);
      }
      if (this.selected === 'needs_decision' && (eligible.size || this.bulkRequest?.scope === 'needs_decision')) {
        this.list.append(this.decisionBulkControls(visible.filter((order) => eligible.has(order.workOrderId)).map((order) => order.workOrderId)));
      }
      const summary = cleanupSummaryFor(orders);
      const retryStale = this.bulkRequest?.scope === 'stale';
      if (this.allowBulk && (retryStale || (this.selected === 'completed_digest' && summary.eligibleCount > 0))) {
        const cleanup = element('div', 'inbox-cleanup');
        const button = element('button', 'btn-secondary inbox-cleanup-button', '批量清理历史项');
        button.type = 'button'; button.dataset.bulkResolve = 'stale';
        button.disabled = Boolean(this.bulkPending || (this.bulkRequest && !retryStale));
        button.addEventListener('click', () => this.bulkResolve());
        const hintText = retryStale ? '上次请求可安全重试。'
          : `可清理 ${summary.eligibleCount} 条已过期或被接替的记录；不处理待拍板项。`;
        cleanup.append(button, element('span', 'sm-ledger-item-meta', hintText));
        this.list.append(cleanup);
      }
      if (this.bulkMessage) {
        const message = element('p', 'inbox-feedback', this.bulkMessage);
        message.setAttribute('role', 'status'); this.list.append(message);
      }
      for (const order of visible) this.list.append(this.card(order));
      if (!visible.length) this.list.append(element('p', 'mcp-settings-empty', '此栏暂无工单。'));
      if (mayRestoreFocus && focusKey) {
        const node = [...this.list.querySelectorAll('[data-inbox-focus]')].find((candidate) => candidate.dataset.inboxFocus === focusKey);
        node?.focus({ preventScroll: true });
        if (node && selection) node.setSelectionRange(...selection);
      }
      if (tableScroll.size) {
        for (const table of this.list.querySelectorAll(tableSelector)) {
          if (tableScroll.has(table.dataset.inboxFocus)) table.scrollLeft = tableScroll.get(table.dataset.inboxFocus);
        }
      }
      this.list.scrollTop = scrollTop;
    }

    canSelectDecision(order) {
      return this.allowBulk && order.bucket === 'needs_decision' && order.decisionAbandonEligible === true
        && !this.pending.has(`${order.roomId}:${order.workOrderId}`);
    }

    decisionBulkControls(ids) {
      const row = element('div', 'inbox-decision-bulk');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', '待拍板批量操作');
      const add = (action, label, disabled, callback) => {
        const button = element('button', 'btn-secondary', label);
        button.type = 'button'; button.disabled = disabled;
        button.dataset.inboxFocus = `bulk-${action}`;
        button.addEventListener('click', callback);
        row.append(button);
      };
      if (this.bulkRequest?.scope === 'needs_decision') {
        add('retry', '重试上次批量关闭', this.bulkPending, () => this.bulkResolve(this.bulkRequest.workOrderIds));
        return row;
      }
      const selected = ids.filter((id) => this.bulkSelected.has(id));
      const allSelected = selected.length === ids.length;
      const busy = Boolean(this.bulkPending || this.bulkRequest);
      add('select', allSelected ? '取消全选' : '全选当前列表', busy, () => {
        this.bulkSelected = new Set(allSelected ? [] : ids);
        this.render(this.orders);
      });
      add('selected', `批量放弃并关闭（已选 ${selected.length} 条）`, busy || !selected.length,
        () => this.bulkResolve(selected.slice(0, BULK_BATCH_LIMIT), ids.length));
      add('next', `批量关闭全部历史待拍板（单批 ${BULK_BATCH_LIMIT} 条）`, busy,
        () => this.bulkResolve(ids.slice(0, BULK_BATCH_LIMIT), ids.length));
      return row;
    }

    saveDisclosure(id, disclosure) {
      if (disclosure.open) this.expanded.add(id); else this.expanded.delete(id);
    }

    disclosure(key, part, title, fill, className = '') {
      const id = JSON.stringify([key, part]);
      const details = element('details', `inbox-disclosure ${className}`.trim());
      const summary = element('summary', 'inbox-evidence-summary', title);
      summary.dataset.inboxFocus = id;
      details.append(summary);
      this.disclosures.set(id, details);
      let rendered = false;
      const open = () => {
        if (!details.open || rendered) return;
        rendered = true;
        fill(details);
        const inner = [...details.querySelectorAll('a, button, [tabindex]')].filter((node) => !node.dataset.inboxFocus);
        for (const [index, node] of inner.entries()) {
          node.dataset.inboxFocus = JSON.stringify([id, index, node.getAttribute('href') || '', node.getAttribute('aria-label') || '']);
        }
      };
      details.open = this.expanded.has(id);
      open();
      details.addEventListener('toggle', () => {
        if (this.disclosures.get(id) !== details) return;
        this.saveDisclosure(id, details);
        open();
      });
      return details;
    }

    readable(parent, text) {
      const body = element('div', 'md-body inbox-markdown');
      if (this.renderMarkdown) this.renderMarkdown(body, text);
      else body.textContent = text;
      for (const wrap of body.querySelectorAll('.md-table-wrap')) {
        wrap.tabIndex = 0;
        wrap.setAttribute('role', 'region');
        wrap.setAttribute('aria-label', '验收表格，可横向滚动');
      }
      parent.append(body);
    }

    rawSection(parent, label, text) {
      if (typeof text !== 'string' || !text.length) return;
      const section = element('section', 'inbox-source-section');
      const head = element('div', 'inbox-source-head');
      head.append(element('h5', 'inbox-evidence-heading', label));
      if (this.copyText) {
        const copy = element('button', 'btn-ghost-sm', '复制');
        copy.type = 'button';
        copy.setAttribute('aria-label', `复制${label}`);
        const status = element('span', 'inbox-source-message');
        status.setAttribute('role', 'status');
        copy.addEventListener('click', async () => {
          const ok = await this.copyText(text);
          status.textContent = ok ? '已复制' : '复制失败，请选中文本手动复制。';
          if (copy.isConnected && document.activeElement === document.body) copy.focus({ preventScroll: true });
        });
        head.append(copy, status);
      }
      section.append(head, element('pre', 'inbox-evidence', text));
      parent.append(section);
    }

    source(parent, order, history, criteria) {
      const add = (title, text) => this.rawSection(parent, title, text);
      parent.append(element('p', 'inbox-preview-note', '这里只显示台账已返回的文字。交付摘要和历史可能是预览，不保证包含完整材料。'));
      add('留存验收说明', order.verificationEvidence);
      for (const [index, entry] of history.entries()) {
        const title = index === 0 ? '最近一轮' : `往前第 ${index + 1} 轮`;
        add(`${title}记录`, [entry.at || entry.createdAt, entry.verdict, entry.status].filter(Boolean).join('\n'));
        add(`${title}证据`, entry.evidence);
        if (entry.reason !== entry.evidence) add(`${title}原因`, entry.reason);
      }
      add('交付摘要', order.summary);
      criteria.forEach((value, index) => add(`验收标准 ${index + 1}`, value));
      add('错误信息', order.error);
      add('排查说明', order.triageReason);
      add('阻塞核查', order.escalationMeta?.whyNotSelfHealable);
      const planes = order.escalationMeta?.checkedControlPlanes;
      if (Array.isArray(planes)) add('已检查的控制面', planes.map((plane) => `已查 ${plane}`).join('\n'));
      add('任务记录', [
        `任务：${order.workOrderId}`, order.headSha && `交付 Commit：${order.headSha}`,
        order.verifiedAt && `验收时间：${order.verifiedAt}`,
        order.supersededByWorkOrderId && `接替任务：${order.supersededByWorkOrderId}`,
        order.humanApprovedAt && `人工批准时间：${order.humanApprovedAt}`,
        order.approvedHeadSha && `批准 Commit：${order.approvedHeadSha}`,
      ].filter(Boolean).join('\n'));
      const release = order.releaseStatus || order.releaseEvidence || order.deliveryEvidence;
      if (release) {
        const fields = ['status', 'prNumber', 'sha', 'commit', 'manifestCommit', 'version', 'manifestVersion', 'hostVersion',
          'sha256', 'manifestSha256', 'verifiedAt', 'note'];
        const record = Object.fromEntries(RELEASE_STAGES.filter(([key]) => release[key]).map(([key]) => [
          key, Object.fromEntries(fields.filter((field) => ['string', 'number'].includes(typeof release[key][field]))
            .map((field) => [field, release[key][field]])),
        ]));
        if (Object.keys(record).length) add('发布记录', JSON.stringify(record, null, 2));
      }
    }

    acceptanceDetails(parent, order, key, brief, label) {
      const stages = releaseStagesFor(order);
      const overview = element('dl', 'inbox-brief');
      const values = acceptanceOverview(order, brief, label, stages);
      ['当前结果', '原因或缺项', '下一步'].forEach((title, index) => {
        overview.append(element('dt', '', title), element('dd', '', values[index]));
      });
      parent.append(overview);
      if (order.releaseStatus || order.releaseEvidence || order.deliveryEvidence || order.bucket === 'completed_digest'
        || ['completed', 'done'].includes(order.status) || order.verificationStatus === 'verified') {
        const row = element('div', 'inbox-release-status');
        row.setAttribute('aria-label', '发布状态边界');
        for (const stage of stages) {
          const pill = element('span', `inbox-release-pill is-${stage.status}`, stage.plainLabel);
          pill.dataset.releaseStage = stage.key;
          row.append(pill);
        }
        parent.append(row);
      }

      // The service appends verdicts in order. The rejection counter is not a round number.
      const history = (Array.isArray(order.verificationHistory) ? order.verificationHistory : []).filter(Boolean).reverse();
      const latest = history[0];
      const evidence = order.verificationEvidence || '';
      const sameReview = Boolean(latest?.evidence && latest.at && latest.at === order.verifiedAt
        && latest.verdict === order.verificationStatus && latest.verificationRunId && latest.verificationRunId === order.verificationRunId
        && evidence.startsWith(latest.evidence));
      const rounds = element('section', 'inbox-review');
      rounds.append(element('h5', 'inbox-evidence-heading', '最新一轮审校说明'));
      const currentNotice = evidence && previewNotice(evidence, 2000);
      if (currentNotice && !values.includes(currentNotice)) rounds.append(element('p', 'inbox-preview-note', currentNotice));
      const findingList = reviewFindings(order.latestReview);
      if (latest) {
        const roundKey = (entry) => {
          const at = entry.at || entry.createdAt;
          return JSON.stringify(['round', entry.verificationRunId, at, entry.attempt, at || entry.verificationRunId
            ? null : history.length - history.indexOf(entry)]);
        };
        const labelFor = (entry) => `${REVIEW_RESULTS.get(entry.verdict || entry.status) || '结果未确认'} · ${reviewTime(entry)}`;
        const review = (details, entry, text, isCurrent = false) => {
          if (entry.reason && entry.reason !== text) this.readable(details, entry.reason);
          const note = !isCurrent && previewNotice(text, 600);
          if (note) details.append(element('p', 'inbox-preview-note', note));
          if (text) this.readable(details, text);
          else if (!entry.reason) details.append(element('p', 'inbox-preview-note', '这轮未返回验收说明。'));
        };
        const current = order.latestReview || latest;
        const latestSection = element('section', 'inbox-latest-review');
        latestSection.append(element('p', 'inbox-review-result', `最近一轮 · ${labelFor(current)}`));
        if (findingList) latestSection.append(findingList);
        review(latestSection, latest, sameReview ? evidence : latest.evidence || '', sameReview);
        rounds.append(latestSection);
        if (history.length > 1) {
          rounds.append(element('h5', 'inbox-evidence-heading', '过往验收'));
          for (const entry of history.slice(1)) {
            rounds.append(this.disclosure(key, roundKey(entry), labelFor(entry), (details) => review(details, entry, entry.evidence || '')));
          }
        }
      } else {
        if (order.latestReview) rounds.append(element('p', 'inbox-review-result',
          `${REVIEW_RESULTS.get(order.latestReview.verdict) || '结果未确认'} · ${reviewTime(order.latestReview)}`));
        if (findingList) rounds.append(findingList);
        if (!order.latestReview && !evidence) rounds.append(element('p', 'inbox-preview-note', '这条记录没有返回验收说明或轮次。'));
      }
      parent.append(rounds);
      if (evidence && !sameReview) {
        const retained = element('section', 'inbox-retained');
        retained.append(element('h5', 'inbox-evidence-heading', '本单留存说明'),
          element('p', 'inbox-preview-note', '台账未确认这份说明属于哪一轮。'));
        this.readable(retained, evidence);
        parent.append(retained);
      }
      const links = evidenceLinks(order);
      if (order.summary || links.children.length) {
        parent.append(element('h5', 'inbox-evidence-heading', '交付摘要'));
        if (order.summary) this.readable(parent, order.summary);
        if (links.children.length) parent.append(links);
      }
      const criteria = (Array.isArray(order.acceptanceCriteria) ? order.acceptanceCriteria : []).map(criteriaText);
      if (criteria.length) parent.append(this.disclosure(key, 'criteria', '查看验收标准', (details) => {
        const items = element('ol', 'inbox-criteria');
        for (const text of criteria) {
          const item = element('li');
          this.readable(item, text || '未记录此项标准。');
          items.append(item);
        }
        details.append(items);
      }));
      parent.append(this.disclosure(key, 'source', '原始完整记录（含复制）', (details) => this.source(details, order, history, criteria)));
    }

    card(order) {
      const key = `${order.roomId}:${order.workOrderId}`;
      const card = element('article', `sm-ledger-item inbox-card is-${order.bucket}`);
      card.dataset.ledgerWoId = order.workOrderId;
      card.setAttribute('role', 'listitem');
      card.setAttribute('aria-busy', String(this.pending.has(key)));
      const head = element('div', 'sm-ledger-item-head');
      const brief = order.bucket === 'needs_decision' ? briefFor(order) : null;
      const safeTitle = excerpt(order.title, 240);
      if (this.canSelectDecision(order)) {
        const label = element('label', 'inbox-select');
        const checkbox = element('input');
        checkbox.type = 'checkbox';
        checkbox.checked = this.bulkSelected.has(order.workOrderId);
        checkbox.disabled = Boolean(this.bulkPending || this.bulkRequest);
        checkbox.setAttribute('aria-label', `选择工单：${safeTitle || '待处理任务'}`);
        checkbox.dataset.inboxFocus = JSON.stringify([key, 'bulk-select']);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) this.bulkSelected.add(order.workOrderId);
          else this.bulkSelected.delete(order.workOrderId);
          this.render(this.orders);
        });
        label.append(checkbox);
        head.append(label);
      }
      head.append(element('h4', 'sm-ledger-item-title', safeTitle || '待处理任务'));
      const triaging = order.bucket === 'in_flight' && (order.triageState === 'needs_lead_triage' || triageIncomplete(order));
      const humanLabel = brief?.decisionKind === 'circuit_breaker' ? '自动恢复已暂停' : brief?.badgeLabel;
      const label = triaging ? (triageIncomplete(order) ? '自动排查未完成' : '自治排障中') : brief ? humanLabel
        : order.humanResolvedAt ? '人工归档 · 非自动验收'
          : order.autoArchivedReason === 'superseded' || order.supersededByWorkOrderId || order.supersededBy ? '已由新任务接替'
            : order.autoArchivedReason === 'stale' ? '历史异常（已过期）'
              : order.verificationStatus === 'escalated'
                ? order.bucket === 'completed_digest' ? '已归档' : STATUS[order.status] || '系统自动推进中'
                : (Object.hasOwn(STATUS, order.verificationStatus) && STATUS[order.verificationStatus])
                  || (Object.hasOwn(STATUS, order.status) && STATUS[order.status]) || '状态未确认';
      head.append(element('span', triaging ? 'sm-ledger-pill inbox-triage-badge' : 'sm-ledger-pill', label));
      card.append(head);
      card.append(element('p', 'sm-ledger-item-meta', [
        order.projectRepo || order.roomTitle || '独立工作区',
        `节点：${order.targetDisplayName || order.targetHostId || '—'}`,
        this.elapsed(order),
      ].filter(Boolean).join(' · ')));
      if (!brief) {
        const strip = statusStrip(order, key);
        if (strip) card.append(strip);
        const reason = triaging ? excerpt(order.triageReason) || excerpt(order.verificationEvidence)
          : order.status === 'queued_blocked' ? excerpt(order.dependencyState?.reason) : '';
        if (reason || triaging) card.append(element('p', 'inbox-triage-summary',
          reason || (triageIncomplete(order) ? '暂未确认原因，当前无需人工操作。' : '系统正在后台自动排查异常原因，当前无需人工操作。')));
      }
      if (order.humanAckAt) card.append(element('span', 'sm-ledger-item-meta', `已阅${order.humanAckNote ? `：${order.humanAckNote}` : ''}`));
      if (order.humanApprovedAt) card.append(element('span', 'sm-ledger-item-meta', '已记录人类批准；不替代验收或执行审批门禁。'));
      if (order.humanResolvedAt) card.append(element('p', 'sm-ledger-item-meta', order.resolutionNote || '人类已标记解决'));
      const retryPayload = this.requests.get(key);
      if (retryPayload) {
        const recovery = element('div', 'inbox-recovery');
        recovery.append(element('p', 'sm-ledger-item-meta', '上次操作仍待确认，可安全重试原请求；不会新建重复返工。'));
        const retry = element('button', 'btn-secondary', '重试原决策');
        retry.type = 'button'; retry.disabled = this.pending.has(key);
        retry.dataset.decisionRetry = key;
        retry.dataset.inboxFocus = JSON.stringify([key, 'retry']);
        retry.addEventListener('click', () => {
          this.drafts.set(key, { note: retryPayload.note, rework: retryPayload.action === 'reject_rework' });
          this.decide(order, retryPayload.action);
        });
        recovery.append(retry); card.append(recovery);
      } else if (order.pendingHumanDecision) {
        card.append(element('p', 'sm-ledger-item-meta', '返工提交待恢复，请原操作成员打开看板重试原决策。'));
      }
      if (order.bucket === 'needs_decision') {
        const summary = element('section', 'inbox-decision-summary');
        const strip = statusStrip(order, key);
        if (strip) summary.append(strip);
        summary.append(element('p', 'inbox-decision-outcome', brief.whatHappened));
        const line = (title, text) => {
          const row = element('p');
          row.append(element('strong', '', title), element('span', '', text));
          return row;
        };
        summary.append(line('卡在哪里：', brief.whyNeedYou));
        if (brief.decisionKind === 'circuit_breaker') {
          const findings = reviewFindings(order.latestReview);
          if (findings) summary.append(findings);
        }
        summary.append(line('需要你做什么：', brief.whatToDo));
        const mergeApproval = order.pendingHumanApproval && order.approvalStartsMerge === true
          && Number.isSafeInteger(order.deliverySummary?.prNumber) && order.deliverySummary.prNumber > 0;
        const consequence = brief.decisionKind === 'auth_or_credential' ? '重检会提交一次状态检查。'
          : ['timeout_retry', 'host_offline'].includes(brief.decisionKind) ? '一键继续会直接排队交由负责人核查并续跑；去聊天只填入草稿，不会自动发送或重跑。'
            : mergeApproval ? '批准将请求合入当前提交，是否合入以结果为准。提交意见会启动返工。'
              : order.pendingHumanApproval && azurePrLink(order.deliverySummary) ? '批准只记录授权，仍需在 Azure DevOps 完成合并。提交意见会启动返工。'
              : order.pendingHumanApproval ? '批准会记录授权，不表示已合入。提交意见会启动返工。' : '填写意见后，提交才会启动返工。';
        summary.append(element('p', 'inbox-action-hint', `${consequence}关闭或忽略只归档，不合入、不重跑。`));
        card.append(summary);
        const draft = this.drafts.get(key) || { note: '', rework: false };
        this.drafts.set(key, draft);
        const note = element('textarea', 'inbox-note');
        note.rows = 2; note.maxLength = 2000; note.value = draft.note;
        note.placeholder = draft.rework ? '写一句具体返工意见（必填）' : '简短备注（可选）';
        note.setAttribute('aria-label', '决策备注或返工意见');
        note.dataset.inboxInput = key;
        note.dataset.inboxFocus = JSON.stringify([key, 'note']);
        note.addEventListener('input', () => { draft.note = note.value; });
        note.disabled = this.pending.has(key);
        if (draft.rework) card.append(note);
        const actions = element('div', 'sm-ledger-item-actions inbox-actions');
        const add = (action, label) => {
          const button = element('button', action === 'approve' || action === 'reject_rework' ? 'btn-primary' : 'btn-ghost-sm', label);
          button.type = 'button'; button.dataset.decisionAction = action;
          button.dataset.inboxFocus = JSON.stringify([key, action]);
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => this.decide(order, action));
          actions.append(button);
        };
        const direction = (label) => {
          const button = element('button', 'btn-primary', label);
          button.type = 'button'; button.dataset.decisionAction = 'write_direction';
          button.dataset.inboxFocus = JSON.stringify([key, 'write_direction']);
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => {
            draft.rework = true;
            this.render(this.orders);
            [...this.list.querySelectorAll('textarea')].find((input) => input.dataset.inboxInput === key)?.focus();
          });
          actions.append(button);
        };
        if (['timeout_retry', 'host_offline'].includes(brief.decisionKind)) {
          for (const [act, cls, lbl, mode] of [
            ['continue_retry', 'btn-primary', '一键继续', 'continue'],
            ['chat_retry', 'btn-ghost-sm', brief.decisionKind === 'timeout_retry' ? '去聊天重派/拆单' : '去聊天重检续跑', false],
          ]) {
            const btn = element('button', cls, lbl);
            btn.type = 'button'; btn.dataset.decisionAction = act; btn.dataset.inboxFocus = JSON.stringify([key, act]);
            btn.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
            btn.addEventListener('click', () => this.prepareRetry(order, mode));
            actions.append(btn);
          }
        } else if (brief.decisionKind === 'auth_or_credential') {
          const button = element('button', 'btn-primary', '我已完成登录，重检');
          button.type = 'button'; button.dataset.decisionAction = 'recheck';
          button.dataset.inboxFocus = JSON.stringify([key, 'recheck']);
          button.disabled = this.pending.has(key) || Boolean(order.pendingHumanDecision);
          button.addEventListener('click', () => this.prepareRetry(order, true));
          actions.append(button);
        } else if (brief.decisionKind === 'approval_or_choice') {
          if (order.pendingHumanApproval) add('approve', mergeApproval ? `批准合入 PR #${order.deliverySummary.prNumber}` : '批准放行');
          if (!draft.rework) direction('写意见调整');
        } else if (!draft.rework) direction('写一句方向重做');
        if (draft.rework) add('reject_rework', '提交返工意见');
        add('resolve', brief.decisionKind === 'auth_or_credential' ? '暂不配置，忽略'
          : ['timeout_retry', 'approval_or_choice', 'host_offline'].includes(brief.decisionKind) ? '不再需要，关闭' : '放弃并关闭');
        card.append(actions);
      }
      const feedback = this.messages.get(key);
      if (feedback) {
        const banner = element('div', `inbox-action-feedback${feedback.error ? ' inbox-action-feedback-error' : ''}`);
        const message = element('p', 'inbox-feedback', feedback.text);
        message.setAttribute('role', feedback.error ? 'alert' : 'status');
        banner.append(message);
        if (feedback.continuation) {
          const button = element('button', 'btn-primary', '发给 Super Master 新建续跑单');
          button.type = 'button';
          button.disabled = this.pending.has(key);
          button.dataset.inboxFocus = JSON.stringify([key, 'continuation']);
          button.addEventListener('click', () => this.prepareRetry(order, false, feedback.continuation));
          banner.append(button);
        }
        if (feedback.refreshPrompt && typeof this.refresh === 'function') {
          const btn = element('button', 'btn-secondary', '刷新当前问题');
          btn.type = 'button'; btn.disabled = this.pending.has(key); btn.dataset.inboxFocus = JSON.stringify([key, 'refresh-ask']);
          btn.addEventListener('click', () => { Promise.resolve(this.refresh()).catch(() => {}); });
          banner.append(btn);
        }
        card.append(banner);
      }
      const navigation = element('div', 'sm-ledger-item-actions');
      const nav = (label, callback) => {
        const button = element('button', 'btn-ghost-sm', label);
        button.type = 'button';
        button.dataset.inboxFocus = JSON.stringify([key, label]);
        button.addEventListener('click', async () => {
          button.disabled = true;
          try { await callback(); } catch (error) {
            this.messages.set(key, { text: error.message || '操作失败，请重试', error: true });
            this.render(this.orders);
          } finally { button.disabled = false; }
        });
        navigation.append(button);
      };
      if (order.targetSessionId) nav('打开执行会话', () => this.navigate(order.targetSessionId));
      if (order.ownerKind === 'project_coordinator') nav('打开项目会话', () => this.navigate(order.roomId));
      else if (order.ownerKind !== 'super_master' && order.roomTitle) nav('跳转项目群', () => this.navigate(order.roomId, true));
      if (this.openIssue && order.roomId) nav('GitHub Issue', () => this.openIssue(order));
      if (order.ownerKind !== 'project_coordinator' && ['running', 'queued', 'queued_blocked', 'retrying'].includes(order.status)) {
        nav(order.status === 'queued_blocked' ? '取消排队' : '急停', () => this.stop(order));
      }
      if (navigation.children.length > 0) card.append(navigation);
      card.append(this.disclosure(key, 'acceptance', '查看详情',
        (details) => this.acceptanceDetails(details, order, key, brief, label), 'sm-ledger-quote-details inbox-details'));
      return card;
    }

    async prepareRetry(order, mode = false, continuation = null) {
      const key = `${order.roomId}:${order.workOrderId}`;
      if (this.pending.has(key)) return;
      const isRecheck = mode === true || mode === 'recheck', isContinue = mode === 'continue';
      this.pending.add(key);
      this.messages.set(key, { text: isRecheck ? '正在提交重检…' : (isContinue ? '正在提交继续执行…' : '正在打开 Super Master…'), continuation });
      this.render(this.orders);
      try {
        const title = String(order.title || '原任务').replace(/\s+/g, ' ');
        const leadIn = isRecheck ? '我已在执行节点完成登录或配置，请安全重检并继续原任务，不要索取或输出凭据。'
          : continuation ? '请核对原任务的已有交付与中断原因，保留已有成果，并按以下返工意见新建续跑工单。'
            : (briefFor(order).decisionKind === 'host_offline' ? '请先核查原执行节点及同类在线节点状态，保留已有成果，安全续跑未完成部分。'
              : '请核对原任务的已有交付与中断原因，保留已有成果，将剩余任务拆小后安全续跑。');
        const prompt = [leadIn, `原任务：${title}`, order.projectRepo && `仓库：${order.projectRepo}`,
          `continuationOf: ${order.roomId}/${order.workOrderId}`, continuation && `返工意见：${continuation.note}`,
          '沿用原任务验收标准与权限边界；先检查节点及当前状态，避免重复执行。'].filter(Boolean).join('\n');
        if ((isRecheck || isContinue) && typeof this.recheck === 'function') await this.recheck(order, prompt);
        else await this.chatRetry(order, prompt);
        this.messages.delete(key);
      } catch (error) {
        const prefix = isRecheck ? '重检提交失败' : (isContinue ? '继续提交失败' : '打开聊天失败');
        this.messages.set(key, { text: `${prefix}：${error.message || '请重试。'}`, error: true, continuation });
      } finally {
        this.pending.delete(key); this.render(this.orders);
      }
    }

    async bulkResolve(workOrderIds = null, eligibleCount = 0) {
      if (!this.allowBulk || this.bulkPending) return;
      const scope = workOrderIds ? 'needs_decision' : 'stale';
      if (this.bulkRequest && this.bulkRequest.scope !== scope) return;
      if (workOrderIds && !workOrderIds.length) return;
      const abandon = scope === 'needs_decision';
      const preview = cleanupSummaryFor(this.orders);
      const previewExcluded = formatExcludedReasons(preview.excludedSummary);
      const confirmLines = abandon ? [
        `确定放弃并关闭${this.bulkRequest ? '上次请求中的' : '本批'} ${workOrderIds.length} 条待拍板工单？`,
        '仅关闭非活跃且无需逐条审批的工单。关闭后不可恢复，不代表验收通过。',
        ...(eligibleCount > workOrderIds.length ? [`本批之外还有 ${eligibleCount - workOrderIds.length} 条可继续处理。`] : []),
      ] : [
        '确定批量关闭历史项？',
        `当前可清理候选：${preview.eligibleCount} 条（单批上限 ${preview.batchLimit} 条，本批预计处理 ${preview.batchCount} 条${preview.eligibleCount > preview.batchLimit ? `，剩余 ${preview.eligibleCount - preview.batchLimit} 条可再次清理` : ''}）。`,
        previewExcluded
          ? `未纳入 ${preview.excludedSummary.total} 条：${previewExcluded}。`
          : '仅归档已过期的旧异常或已由新任务接替的终态记录。',
        '不会关闭待人工拍板、多次升级保护项、执行中、登录待办或待审批任务，也不会标记验收通过。',
      ];
      if (!this.confirm(confirmLines.join('\n'))) return;
      this.bulkRequest ||= {
        scope, ...(abandon ? { workOrderIds } : {}),
        note: abandon ? '用户批量放弃并关闭待拍板工单' : '用户从任务看板批量关闭历史项',
        idempotencyKey: `bulk_${crypto.randomUUID()}`,
      };
      this.bulkPending = true; this.bulkMessage = abandon ? '正在关闭待拍板工单…' : '正在清理历史项…'; this.render(this.orders);
      try {
        const result = await this.api('/api/super-master/work-orders/bulk-resolve', {
          method: 'POST', timeoutMs: 45000,
          body: JSON.stringify(this.bulkRequest),
        });
        if (!Array.isArray(result?.workOrders) || !Number.isSafeInteger(result.resolvedCount) || result.resolvedCount < 0
          || !Number.isSafeInteger(result.remainingCount) || result.remainingCount < 0) {
          throw new Error('Invalid bulk cleanup response');
        }
        this.onBulkUpdate(result.workOrders);
        const batchLimit = Number.isSafeInteger(result.batchLimit) && result.batchLimit > 0
          ? result.batchLimit : BULK_BATCH_LIMIT;
        const excluded = result.excludedSummary || preview.excludedSummary;
        const excludedReasons = formatExcludedReasons(excluded);
        const parts = abandon ? [`已关闭 ${result.resolvedCount} 条待拍板工单。`] : [
          result.resolvedCount === 0 && result.remainingCount === 0
            ? `已关闭 0 条历史项（当前无可清理候选）；当前决策任务不受影响。`
            : `已关闭 ${result.resolvedCount} 条历史项（本次已归档 ${result.resolvedCount} 条）；当前决策任务不受影响。`,
        ];
        if (result.alreadyResolvedCount) parts.push(`另有 ${result.alreadyResolvedCount} 条此前已归档。`);
        if (abandon) {
          if (result.remainingCount) parts.push(`还有 ${result.remainingCount} 条可关闭，可继续下一批（单批最多 ${batchLimit} 条）。`);
        } else if (result.remainingCount) {
          parts.push(`还有 ${result.remainingCount} 条历史项（剩余可清理 ${result.remainingCount} 条，单批上限 ${batchLimit} 条，可再次清理）。`);
        } else {
          parts.push('剩余可清理 0 条。');
        }
        if (!abandon && excluded && excluded.total > 0) {
          parts.push(`未纳入 ${excluded.total} 条${excludedReasons ? `（${excludedReasons}）` : ''}。`);
        }
        if (result.syncPending) parts.push('实时同步延迟，其他页面可能稍后才看到更新。');
        this.bulkMessage = parts.join(' ');
        this.bulkRequest = null;
      } catch (error) {
        if (Array.isArray(error.data?.workOrders)) this.onBulkUpdate(error.data.workOrders);
        const count = Number.isSafeInteger(error.data?.resolvedCount) && error.data.resolvedCount > 0
          ? `本次已关闭 ${error.data.resolvedCount} 条。` : '';
        const needsNewConfirmation = [400, 401, 403, 404, 409].includes(error.status);
        if (needsNewConfirmation) this.bulkRequest = null;
        const reason = error.code === 'TIMEOUT' ? '请求超时，服务端可能仍在处理'
          : error.status === 403 ? '部分记录已不可访问'
          : error.status === 409 ? '部分记录状态已变化，需要重新核对'
          : '暂时无法确认服务端结果';
        const action = abandon ? '关闭' : '清理';
        const next = needsNewConfirmation ? `请核对台账后重新确认${action}。` : `可重试同一次${action}，不会重复归档。`;
        this.bulkMessage = `${action}未完成：${reason}。${count}${next}`;
      } finally {
        try {
          this.render(this.orders);
          await this.refresh({ afterBulk: true });
        } catch {
          this.bulkMessage += ' 台账未能刷新，请点击“刷新”重试。';
        } finally {
          this.bulkPending = false;
          this.onBulkSettled();
          this.render(this.orders);
        }
      }
    }

    elapsed(order, nowMs = Date.now()) {
      const createdMs = Date.parse(order.createdAt);
      const end = order.humanResolvedAt || order.verifiedAt || order.updatedAt;
      const endMs = end ? Date.parse(end) : NaN;
      const time = Number.isFinite(endMs) ? new Date(endMs).toLocaleString() : '';
      if (order.bucket === 'in_flight') {
        const parts = [];
        if (Number.isFinite(createdMs)) {
          const sinceCreatedMin = Math.floor(Math.max(0, (nowMs - createdMs) / 60000));
          parts.push(`建单至今 ${sinceCreatedMin} 分钟`);
        }
        const activelyExecuting = (
          order.status === 'running'
          || order.verificationStatus === 'verifying'
          || order.latestAppendStatus === 'running'
        ) && !['queued', 'preparing'].includes(order.status);
        const runStartRaw = order.currentRunStartedAt
          || (order.verificationStatus !== 'pending_delivery' ? order.startedAt : '');
        const runStartMs = runStartRaw ? Date.parse(runStartRaw) : NaN;
        if (activelyExecuting && Number.isFinite(runStartMs) && runStartMs <= nowMs) {
          const runMin = Math.floor(Math.max(0, (nowMs - runStartMs) / 60000));
          parts.push(`本轮执行耗时 ${runMin} 分钟`);
        }
        if (time) parts.push(time);
        return parts.join(' · ');
      }
      const duration = Math.max(0, (endMs - createdMs) / 60000);
      return `${Number.isFinite(duration) ? `${Math.floor(duration)} 分钟` : ''}${time ? ` · ${time}` : ''}`;
    }

    async decide(order, action) {
      const key = `${order.roomId}:${order.workOrderId}`;
      if (this.pending.has(key)) return;
      const note = (this.drafts.get(key)?.note || '').trim();
      if (action === 'reject_rework' && !note) {
        this.messages.set(key, { text: '请先填写返工意见。', error: true }); this.render(this.orders); return;
      }
      let payload = this.requests.get(key);
      if (payload && (payload.action !== action || payload.note !== note)) {
        this.messages.set(key, { text: '上次请求结果未知，请保留原备注并重试同一操作。', error: true });
        this.render(this.orders); return;
      }
      payload ||= {
        action, note, roomId: order.roomId, expectedUpdatedAt: order.updatedAt,
        expectedDecisionVersion: order.humanDecisionVersion || 0,
        idempotencyKey: `decision_${crypto.randomUUID()}`,
        ...(action === 'approve' && order.headSha ? { approvedHeadSha: order.headSha } : {}),
      };
      this.requests.set(key, payload);
      this.pending.add(key);
      this.messages.set(key, { text: '正在保存…' });
      this.render(this.orders);
      try {
        const result = await this.api(`/api/super-master/work-orders/${encodeURIComponent(order.workOrderId)}/decision`, {
          method: 'POST', body: JSON.stringify(payload),
        });
        this.requests.delete(key);
        const mdFeedback = action === 'approve' && result.mergeDispatch
          ? (typeof root.HumanDecisionsFilters?.formatMergeDispatchFeedback === 'function'
            ? root.HumanDecisionsFilters.formatMergeDispatchFeedback(result.mergeDispatch, result.workOrder, { isL3: Boolean(order.headSha) })
            : { tone: result.mergeDispatch.dispatched ? 'success' : 'warning', text: result.mergeDispatch.dispatched ? '已批准 L3 合并，已自动派发宿主机执行 PR 合并' : '目标分支或合并状态已变更，系统已自动处理或排入重审，请稍后刷新查看' })
          : null;
        this.messages.set(key, mdFeedback
          ? { text: `${mdFeedback.text}${result.syncPending ? '（实时同步延迟，请刷新其他窗口）' : ''}`, error: mdFeedback.tone === 'error' }
          : { text: result.syncPending ? '决策已保存，实时同步延迟；请刷新其他窗口。'
            : action === 'approve' ? '批准已记录；若升级原因已解除，请标记解决。' : '决策已保存。' });
        this.onUpdate(result.workOrder);
        await this.refresh();
      } catch (error) {
        const definitive = error.status >= 400 && error.status < 500;
        if (definitive) this.requests.delete(key);
        if (error.data?.workOrder) this.onUpdate(error.data.workOrder);
        if (error.status === 409 && ['ASK_SUPERSEDED', 'STALE_HUMAN_DECISION', 'DECISION_NOT_REQUIRED'].includes(error.data?.code)) {
          const superseded = error.data.code === 'ASK_SUPERSEDED';
          const notice = '该提示已失效或已被更新的提问替代，请刷新查看当前问题后再操作。';
          this.messages.delete(key);
          try {
            await this.refresh();
            if (this.orders.some((current) => current.roomId === order.roomId
              && current.workOrderId === order.workOrderId && current.bucket === 'needs_decision')) {
              this.messages.set(key, superseded ? { text: notice, error: true, refreshPrompt: true } : { text: '工单状态有变化，请重新确认。' });
            }
          } catch {
            this.messages.set(key, superseded
              ? { text: `${notice} 自动刷新失败，请点击下方“刷新当前问题”重试。`, error: true, refreshPrompt: true }
              : { text: '无法刷新工单，请刷新后重试。', error: true });
          }
          return;
        }
        const continuation = error.data?.continuation?.required === true ? { note: payload.note } : null;
        this.messages.set(key, {
          text: continuation
            ? `无法直接追加返工，原单及返工意见已保留。可请 Super Master 新建续跑工单；只填草稿，不会自动发送。${error.message ? ` 原因：${error.message}` : ''}`
            : `${error.message || '请求失败'}${definitive ? ' 请刷新后重试。' : ' 请用同一操作和备注重试（不会重复提交）。'}`,
          error: true, continuation,
        });
      } finally {
        this.pending.delete(key);
        this.render(this.orders);
      }
    }
  }

  root.DecisionInbox = DecisionInbox;
  root.DecisionInboxCounts = countsFor;
  root.DecisionInboxBrief = briefFor;
  root.DecisionInboxReleaseStages = releaseStagesFor;
})(globalThis);
