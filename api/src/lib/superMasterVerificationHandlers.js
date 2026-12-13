'use strict';

const crypto = require('node:crypto');
const { loadSuperMasterMemoryBlock } = require('./superMasterMemory');
const {
  canMemberAccessAgentNode,
  canMemberAccessSession,
  loadMembers,
} = require('./auth');
const {
  EVENT_TYPES,
  ROLES,
  buildEnvelope,
  sanitizeId,
  sessionGroup,
} = require('./protocol');
const {
  DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY,
  MAX_VERIFICATION_REJECTIONS,
  buildSuperMasterSystemPrompt,
  evaluateSuperMasterActionPolicy,
  evaluateStrictVerificationGate,
  normalizeEscalationMeta,
  normalizeSuperMasterPolicy,
  resolveSuperMasterEffectiveModel,
  readInternalDesignReview,
  canUseBoundedPivot,
  loadBoundedPivotRoot,
  isWorkOrderTimeout,
  superMasterRunnerPayload,
} = require('./superMaster');
const { recoverTimedOutWorkOrder, TIMEOUT_SUGGESTION } = require('./superMasterTimeout');
const {
  withSuperMasterLease,
  compactSuperMaster,
  prepareSuperMasterHandover,
  recordSuperMasterDelivery,
} = require('./superMasterSessions');
const {
  VERIFIER_ROLE,
  startIsolatedVerification,
  notifyVerificationEscalation,
} = require('./superMasterVerifier');
const { getRoomHostIds } = require('./groupChat');
const { summarizeWorkOrder } = require('./workOrders');

async function loadSuperMasterPolicy(store, member) {
  const raw = typeof store.getSuperMasterPolicy === 'function'
    ? await store.getSuperMasterPolicy(member.memberId)
    : null;
  return normalizeSuperMasterPolicy(raw);
}

async function checkSuperMasterPolicyGate(store, actor, actionKey, explicitApproval = false, policy = null) {
  if (!actor || !actor.delegatedBySuperMaster || !actor.member) {
    return { allowed: true, decision: 'allow' };
  }
  const effectivePolicy = policy || await loadSuperMasterPolicy(store, actor.member);
  return evaluateSuperMasterActionPolicy(effectivePolicy, actionKey, { explicitApproval });
}

function createSuperMasterVerificationHandlers({
  getStore,
  sendToGroup,
  loadNodeAndHostMaps,
  mergeAgentWithHeartbeat,
  isWorkOrderOwnerSession,
  authenticateWorkOrderActor,
  buildParticipantInfos,
  canMemberDispatchHost,
  resolveWorkOrderNodeWorkspace,
  dispatchAutomaticWorkOrder,
  dispatchTurnStartReliably,
  appendWorkOrder,
}) {
  async function triggerSuperMasterWorkOrderVerification(store, roomId, workOrder, opts = {}) {
    if (workOrder?.workOrderId) workOrder = await store.getWorkOrder(roomId, workOrder.workOrderId);
    if (!workOrder || workOrder.stoppedAt || workOrder.verificationStatus === 'stopped') return { workOrder };
    let smSessionId = sanitizeId(workOrder && workOrder.dispatchedBySuperMasterSessionId);
    if (!smSessionId || !workOrder || !workOrder.workOrderId) return null;

    let smSession = await store.getSession(smSessionId);
    if (!smSession || !smSession.isSuperMaster || !smSession.hostId) return null;
    const member = loadMembers().find((m) => m && m.memberId === smSession.memberId);
    if (!member) throw new Error('Super Master verification owner is unavailable.');
    const policy = await loadSuperMasterPolicy(store, member);
    if (workOrder.supersededBy || workOrder.verificationStatus === 'superseded'
      || workOrder.humanResolvedAt || workOrder.humanApprovedAt) return { workOrder };
    if (isWorkOrderTimeout(workOrder)) {
      const ownerSession = await store.getSession(roomId);
      const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
      const projectRepo = workOrder.configSnapshot?.projectRepo;
      const roomScope = ownerSession?.kind === 'room' ? new Set(getRoomHostIds(ownerSession)) : null;
      const infos = buildParticipantInfos([...hostMap.keys()], hostMap, nodeMap, ownerSession?.participantConfigs, {
        projectRepo, toolkits: ownerSession?.toolkits || [], member,
      });
      const hosts = infos.filter((info) => {
        if (!canMemberAccessAgentNode(member, info.hostId, nodeMap.get(info.hostId) || null)
          || (roomScope && !roomScope.has(info.hostId))
          || !canMemberDispatchHost(member, info.hostId, info, nodeMap).allowed) return false;
        const workspace = resolveWorkOrderNodeWorkspace({
          hostId: info.hostId, hostInfo: info, hostRecord: hostMap.get(info.hostId),
          agentNode: nodeMap.get(info.hostId), member, projectRepo,
        });
        return workspace.ready && workspace.matchedGit?.pushHealth !== 'blocked';
      }).map((info) => ({
        ...hostMap.get(info.hostId),
        ...mergeAgentWithHeartbeat(nodeMap.get(info.hostId) || null, hostMap.get(info.hostId), Date.now(), member),
      }));
      const sessions = await store.listSessionsForMember(member.memberId, member.role === ROLES.OWNER);
      const owners = sessions.filter((candidate) => candidate.sessionId !== roomId
        && isWorkOrderOwnerSession(candidate) && candidate.sessionRole !== VERIFIER_ROLE
        && canMemberAccessSession(member, candidate, nodeMap.get(candidate.hostId) || null, nodeMap));
      const replacementOrders = (await Promise.all(owners.map((candidate) => (
        store.listWorkOrders(candidate.sessionId, 200, { includeAll: true })
      )))).flat().filter((order) => (order.targetHostIds || Object.keys(order.nodes || {}))
        .every((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null)));
      const recovery = await recoverTimedOutWorkOrder({
        store, workOrder, ownerSession, member, hosts, replacementOrders, dispatch: dispatchAutomaticWorkOrder,
      });
      if (recovery.handled) return recovery;
      if (recovery.exhausted || recovery.reason) {
        const marked = await store.mutateWorkOrder(roomId, workOrder.workOrderId, (latest) => {
          if (latest.stoppedAt || latest.verificationStatus === 'stopped') return { abort: true };
          if (latest.supersededBy || ['running', 'queued', 'retrying'].includes(latest.status)) return { abort: true };
          const evidence = recovery.exhausted ? recovery.suggestion : `自动超时续跑未能启动：${recovery.reason}`;
          if (latest.verificationStatus === 'escalated' && latest.verificationEvidence === evidence) return { abort: true };
          return { patch: {
            verificationStatus: 'escalated', verificationAlertPending: true, verificationEvidence: evidence,
          } };
        });
        if (marked.workOrder.verificationAlertPending) await notifyVerificationEscalation(store, marked.workOrder, sendToGroup);
        return { workOrder: marked.workOrder };
      }
    }
    if (policy.parallelVerification) {
      const { hostMap, nodeMap } = await loadNodeAndHostMaps(store);
      const hosts = Array.from(hostMap.values()).filter((h) => (
        canMemberAccessAgentNode(member, h.hostId, nodeMap.get(h.hostId) || null)
      )).map((h) => mergeAgentWithHeartbeat(nodeMap.get(h.hostId) || null, h, Date.now(), member));
      return startIsolatedVerification({
        store, roomId, workOrder, smSession, policy, hosts, member,
        dispatch: (s, h, envelope, options) => dispatchTurnStartReliably(s, h, envelope, { ...options, requireDurability: true }), send: sendToGroup,
        completedAppendIndex: Number(opts.completedAppendIndex || 0),
      });
    }
    const visited = new Set();
    while (smSession.archivedAt && smSession.nextSessionId) {
      if (visited.has(smSessionId) || visited.size >= 32) throw new Error('Invalid Super Master verification lineage.');
      visited.add(smSessionId);
      smSessionId = smSession.nextSessionId;
      smSession = await store.getSession(smSessionId);
      if (!smSession || smSession.memberId !== member.memberId) throw new Error('Super Master successor is unavailable.');
    }

    const appendIndex = Number(opts.completedAppendIndex || 0);
    const currentRound = Number(workOrder.batchAttempt || 1) + appendIndex;
    const { workOrder: markedWo, result: markResult } = await store.mutateWorkOrder(roomId, workOrder.workOrderId, (latest) => {
      if (latest.stoppedAt || latest.verificationStatus === 'stopped') return { abort: true };
      const notifiedRound = Number(latest.verificationNotifiedAttempt || 0);
      if (notifiedRound >= currentRound && latest.verificationStatus === 'pending_verification') {
        return { abort: true };
      }
      return {
        patch: {
          verificationStatus: 'pending_verification',
        },
        result: { shouldNotify: true },
      };
    });

    if (!markedWo || !markResult || !markResult.shouldNotify) return null;

    const roomSession = await store.getSession(roomId).catch(() => null);
    const isDirectSmOwner = Boolean(roomSession && roomSession.isSuperMaster);
    const roomTitle = isDirectSmOwner ? '' : ((roomSession && roomSession.title) || roomId);
    const boundRepo = (markedWo.configSnapshot && markedWo.configSnapshot.projectRepo && markedWo.configSnapshot.projectRepo.repo)
      || (roomSession && roomSession.projectRepo && roomSession.projectRepo.repo)
      || '';
    const nodes = markedWo.nodes && typeof markedWo.nodes === 'object' ? markedWo.nodes : {};
    const targetIds = Array.isArray(markedWo.targetHostIds) ? markedWo.targetHostIds : Object.keys(nodes);
    const primaryId = targetIds[0] || '';
    const primaryNode = primaryId ? nodes[primaryId] : null;
    const targetHostName = (primaryNode && (primaryNode.displayName || primaryNode.hostId)) || primaryId || '';
    const nodeName = targetHostName || '执行节点';
    const rawDeliverySummary = String(
      (opts.completedAppend && (opts.completedAppend.resultPreview || opts.completedAppend.error))
      || (primaryNode && (primaryNode.latestAppendPreview || primaryNode.resultPreview || primaryNode.error))
      || '',
    ).trim();
    const deliverySummary = rawDeliverySummary
      .replace(/\[工单交付待验收\]/g, '')
      .trim()
      .slice(0, 1600);
    const resultSnippet = (deliverySummary || '（无交付摘要）')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);

    const criteria = Array.isArray(markedWo.acceptanceCriteria) ? markedWo.acceptanceCriteria : [];
    const criteriaText = criteria.length > 0
      ? criteria.map((c, idx) => `  ${idx + 1}. ${c}`).join('\n')
      : '  （未显式列出 DoD，请结合原任务目标核验 commit / 测试 / 部署等可核验证据）';

    const workOrderTitle = markedWo.title || '派单任务';
    const originLine = isDirectSmOwner
      ? `- 派单来源：Super Master 直派${boundRepo ? `（仓库：${boundRepo}）` : ''}（ownerSessionId: ${roomId}，调用 verify_task / append_task 时可省略 roomId）`
      : `- 来源项目群：${roomTitle}（roomId: ${roomId}）`;
    const triggerPrompt = [
      `[工单交付待验收] 工单「${workOrderTitle}」（${markedWo.workOrderId}）已进入终态：${markedWo.status}`,
      originLine,
      `- 执行节点：${nodeName}（${primaryId}）`,
      `- 当前累计驳回次数：${Number(markedWo.verificationAttempts || 0)} / ${MAX_VERIFICATION_REJECTIONS}`,
      `- 验收标准 (DoD)：\n${criteriaText}`,
      `- 节点交付摘要：${resultSnippet}`,
      '',
      '请立即执行验收闭环：',
      '1. 核查交付是否真实满足 DoD（不轻信口头“已完成”，按当前验收严格度核对实际改动/测试/CI/部署证据；如有需要可先用 get_task_status 或只读工具核实）。',
      '2. 必须调用 verify_task 记录验收结论（verdict: "verified" / "rejected" / "escalated"），并将完整可核验证据（commit SHA / 测试结果 / 逐条 DoD 核对）写入 verify_task(evidence) 落盘到任务台账。',
      '3. 若验收不通过且未触发 2 次驳回熔断，调用 append_task 精准指出缺口要求返工；环境阻塞先用授权自愈或换健康节点，仅达熔断阈值或命中升级门禁时标记 escalated。',
      '4. 极简验收回执（聊天流禁刷屏）：',
      '   - 验收通过（verified）：仅用 1 句话告知用户结果与可用时间（例如「✅『xxx』已验收通过并部署中，约 2 分钟后刷新可用。」），不罗列工单 ID、长串 SHA、逐条 DoD 或技术细节；',
      '   - 自动打回返工（rejected 且未熔断）：完成 verify_task + append_task 后只用半句话简报，不展开长文；',
      '   - 阻塞 / 熔断（escalated 或 blocked）：简述根因和已尝试的自愈，仅在命中真 L3 或显式 confirm 时请用户决策；deny 不得执行。',
    ].join('\n');

    const displayContent = `工单「${workOrderTitle}」已交付（${markedWo.status}），正在自动核验…`;

    const notificationKey = crypto.createHash('sha256').update(`${roomId}/${markedWo.workOrderId}/${currentRound}`).digest('hex').slice(0, 24);
    const triggerMessageId = `m_verify_${notificationKey}`;
    const triggerMsg = await store.getMessage(smSessionId, triggerMessageId) || await store.appendMessage(smSessionId, {
      messageId: triggerMessageId,
      role: 'system',
      senderType: 'system',
      senderName: '工单验收闭环',
      content: displayContent,
      superMasterVerificationMeta: {
        workOrderId: markedWo.workOrderId,
        workOrderTitle,
        roomId,
        roomTitle,
        round: currentRound,
        status: markedWo.status,
        targetHostId: primaryId,
        targetHostName,
        deliverySummary,
      },
    });

    await sendToGroup({
      group: sessionGroup(smSessionId),
      message: buildEnvelope(
        'session.message',
        { message: triggerMsg },
        { sessionId: smSessionId, hostId: smSession.hostId },
      ),
    }).catch(() => {});

    const members = loadMembers();
    const ownerMember = members.find((m) => m && m.memberId === sanitizeId(smSession.memberId || ''))
      || members.find((m) => m && m.role === ROLES.OWNER)
      || null;
    const rawPolicy = ownerMember && typeof store.getSuperMasterPolicy === 'function'
      ? await store.getSuperMasterPolicy(ownerMember.memberId).catch(() => null)
      : null;
    const normPolicy = normalizeSuperMasterPolicy(rawPolicy);
    const superMasterSystemPrompt = buildSuperMasterSystemPrompt(normPolicy,
      await loadSuperMasterMemoryBlock(store, smSession.memberId));
    const smCapabilityPacks = Array.isArray(normPolicy.capabilityPacks)
      ? normPolicy.capabilityPacks.filter((p) => p && p.enabled !== false)
      : [];
    const smLocalEditPolicy = normPolicy.localEditPolicy || DEFAULT_SUPER_MASTER_LOCAL_EDIT_POLICY;
    const smRestrictedEdit = smLocalEditPolicy === 'orchestrate_only' || smLocalEditPolicy === 'readonly';
    const smReasoningEffort = normPolicy.reasoningEffort && normPolicy.reasoningEffort !== 'auto'
      ? normPolicy.reasoningEffort
      : '';
    const { hostMap: smHostMap, nodeMap: smNodeMap } = await loadNodeAndHostMaps(store);
    const smModelRes = resolveSuperMasterEffectiveModel(smSession.preferredModel || '', smHostMap.get(smSession.hostId) || null);

    const turnId = `t_verify_${notificationKey}`;
    const envelope = buildEnvelope(
      EVENT_TYPES.TURN_START,
      {
        prompt: triggerPrompt,
        attachments: [],
        ...(smModelRes.effectiveModel ? { model: smModelRes.effectiveModel } : {}),
        executionMode: smRestrictedEdit ? 'readonly' : 'autopilot',
        deliveryMode: 'queue',
        autoApprove: !smRestrictedEdit,
        dshSessionId: smSession.dshSessionId || undefined,
        workspacePath: smSession.workspacePath || undefined,
        member: ownerMember ? {
          memberId: ownerMember.memberId,
          displayName: ownerMember.displayName,
          role: ownerMember.role,
        } : undefined,
        isSuperMaster: true,
        reportFailureToHub: true,
        sourceMessageId: triggerMsg.messageId,
        superMasterSystemPrompt,
        localEditPolicy: smLocalEditPolicy,
        ...(smReasoningEffort ? { reasoningEffort: smReasoningEffort } : {}),
        ...(smCapabilityPacks.length > 0 ? { capabilityPacks: smCapabilityPacks } : {}),
      },
      {
        sessionId: smSessionId,
        turnId,
        hostId: smSession.hostId,
        sessionGroup: sessionGroup(smSessionId),
      },
    );

    const dispatched = await withSuperMasterLease(store, smSessionId, async (latest) => {
      if (latest.hostId !== smSession.hostId || latest.archivedAt || latest.rolloverTargetId) {
        throw new Error('Super Master moved during verification notification; retry the delivery.');
      }
      const currentOrder = await store.getWorkOrder(roomId, markedWo.workOrderId);
      if (Number(currentOrder?.verificationNotifiedAttempt || 0) >= currentRound
        && currentOrder.verificationStatus === 'pending_verification') return { status: 202, alreadyNotified: true };
      const history = (await store.listMessagePage(smSessionId, { limit: 80 })).messages;
      const compacted = await compactSuperMaster(store, latest, member, smNodeMap, smHostMap, { automatic: true, messages: history });
      latest = compacted.session;
      const context = await prepareSuperMasterHandover(store, latest, member, smNodeMap, history);
      Object.assign(envelope.payload, superMasterRunnerPayload(latest));
      envelope.payload.prompt = [context, triggerPrompt].filter(Boolean).join('\n\n');
      await dispatchTurnStartReliably(store, latest.hostId, envelope, {
        requireDurability: true, beforeSend: async () => {
          await recordSuperMasterDelivery(store, latest, triggerMsg, turnId);
          await store.mutateWorkOrder(roomId, markedWo.workOrderId, () => ({
            patch: { verificationNotifiedAttempt: currentRound },
          }));
        },
      });
      return { status: 202 };
    }, { waitMs: 5000 });
    if (dispatched.status !== 202) throw new Error('Super Master is busy handing over; verification notification must be retried.');
    if (dispatched.alreadyNotified) return null;

    return { workOrder: markedWo, triggerMessageId: triggerMsg.messageId, turnId };
  }

  async function returnVerifierRework(store, workOrder, actor) {
    workOrder = await store.getWorkOrder(workOrder.roomId, workOrder.workOrderId);
    if (workOrder.stoppedAt || workOrder.verificationStatus === 'stopped') return workOrder;
    if (isWorkOrderTimeout(workOrder) && !workOrder.supersededBy) {
      const recovery = await triggerSuperMasterWorkOrderVerification(store, workOrder.roomId, workOrder);
      if (recovery?.handled || recovery?.workOrder?.verificationStatus === 'escalated') return recovery.workOrder;
    }
    const roomId = workOrder.roomId;
    const runId = workOrder.verificationReworkRunId;
    if (!runId || !workOrder.verificationReworkAppendId || !workOrder.verificationReworkTurnId) {
      throw new Error('Pending verification rework is missing its originating run or dispatch identifiers.');
    }
    if (runId !== workOrder.verificationRunId) {
      const retired = await store.mutateWorkOrder(roomId, workOrder.workOrderId, (latest) => (
        latest.verificationReworkRunId === runId
          ? { patch: { verificationReworkPending: false, verificationReworkSupersededAt: new Date().toISOString() } }
          : { abort: true }
      ));
      return retired.workOrder;
    }
    const rework = await appendWorkOrder({
      params: { sessionId: roomId, workOrderId: workOrder.workOrderId },
      json: async () => ({
        content: `[自动验收返工] ${workOrder.verificationReworkEvidence}`,
        idempotencyKey: `rework_${runId}`,
      }),
    }, { ...actor, verifierSession: null, reworkIntent: {
      runId, appendId: workOrder.verificationReworkAppendId, turnId: workOrder.verificationReworkTurnId,
    } }, store);
    const result = await store.mutateWorkOrder(roomId, workOrder.workOrderId, (latest) => {
      if (latest.stoppedAt || latest.verificationStatus === 'stopped'
        || latest.verificationReworkRunId !== runId) return { abort: true };
      return { patch: {
        verificationReworkPending: false,
        ...(latest.verificationRunId !== runId ? { verificationReworkSupersededAt: new Date().toISOString() } : {}),
        ...(latest.verificationRunId === runId && rework.status >= 400 ? {
          verificationStatus: 'escalated',
          verificationAlertPending: true,
          escalationMeta: { ...latest.escalationMeta, reworkFailed: true },
          verificationEvidence: `${workOrder.verificationEvidence}\nAutomatic rework could not start: ${rework.jsonBody.error}${workOrder.timeoutContinuation?.count ? `\n${TIMEOUT_SUGGESTION}` : ''}`,
          pendingHumanApproval: rework.jsonBody.code === 'SUPER_MASTER_POLICY_CONFIRM_REQUIRED',
        } : {}),
      } };
    });
    if (result.workOrder.verificationStatus === 'escalated') await notifyVerificationEscalation(store, result.workOrder, sendToGroup);
    return result.workOrder;
  }

  async function handleVerifyWorkOrder(request) {
    const sessionId = sanitizeId(request.params && request.params.sessionId);
    const workOrderId = sanitizeId(request.params && request.params.workOrderId);
    if (!sessionId || !workOrderId) {
      return { status: 400, jsonBody: { error: 'Missing sessionId or workOrderId' } };
    }

    const store = getStore();
    const session = await store.getSession(sessionId);
    if (!session) return { status: 404, jsonBody: { error: 'Session not found' } };
    if (!isWorkOrderOwnerSession(session)) {
      return { status: 400, jsonBody: { error: '仅群聊讨论室或 Super Master 会话支持工单验收。' } };
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
    }

    const { nodeMap } = await loadNodeAndHostMaps(store);
    const actor = await authenticateWorkOrderActor(request, store, session, {
      requireSourceMessage: true,
      body,
      nodeMap,
      verifierAction: 'verify',
    });
    if (!actor.ok) {
      return { status: actor.status, jsonBody: { error: actor.error, code: actor.code } };
    }

    const rawVerdict = String(body.verdict || '').trim().toLowerCase();
    if (!['verified', 'rejected', 'escalated'].includes(rawVerdict)) {
      return {
        status: 400,
        jsonBody: {
          error: 'verdict 必须为 verified、rejected 或 escalated。',
          code: 'INVALID_VERDICT',
        },
      };
    }
    const evidence = String(body.evidence || '').trim().slice(0, 2000);
    if (!evidence) {
      return {
        status: 400,
        jsonBody: {
          error: '必须提供可核验的验收证据（evidence）。',
          code: 'EVIDENCE_REQUIRED',
        },
      };
    }

    const existing = typeof store.getWorkOrder === 'function'
      ? await store.getWorkOrder(sessionId, workOrderId)
      : null;
    if (!existing || existing.roomId !== sessionId) {
      return { status: 404, jsonBody: { error: '派单记录不存在或不属于本群。', code: 'NOT_FOUND' } };
    }

    const superMasterPolicy = (session.isSuperMaster || actor.delegatedBySuperMaster
      || existing.dispatchedBySuperMasterSessionId || existing.ownerKind === 'super_master')
      ? await loadSuperMasterPolicy(store, actor.member)
      : null;
    if (isWorkOrderTimeout(existing) && !existing.supersededBy) {
      const recovery = await triggerSuperMasterWorkOrderVerification(store, sessionId, existing);
      if (recovery?.handled || recovery?.workOrder?.verificationStatus === 'escalated') {
        return { status: 200, jsonBody: {
          workOrder: recovery.workOrder, verdict: recovery.workOrder?.verificationStatus || 'pending_delivery',
          ...(recovery.replacement ? { replacement: recovery.replacement } : {}),
        } };
      }
    }
    const escalationMeta = normalizeEscalationMeta({ ...body, evidence });
    const nowIso = new Date().toISOString();
    const verification = await store.mutateWorkOrder(sessionId, workOrderId, async (latest) => {
      if (latest.stoppedAt || latest.verificationStatus === 'stopped') {
        return { abort: true, result: { strictGate: {
          allowed: false, status: 409, code: 'WORK_ORDER_STOPPED', error: 'Stopped work orders cannot be verified.',
        } } };
      }
      if (latest.supersededBy) {
        return { abort: true, result: { strictGate: {
          allowed: false, status: 409, code: 'WORK_ORDER_SUPERSEDED', error: 'Verify the replacement delivery, not the superseded timeout.',
        } } };
      }
      if (actor.actorType === 'host' && !actor.verifierSession && superMasterPolicy?.parallelVerification
        && latest.verificationRunId && ['preparing', 'verifying'].includes(latest.verificationStatus)) {
        return { abort: true, result: { strictGate: {
          allowed: false, status: 409, code: 'VERIFICATION_IN_FLIGHT',
          error: 'The bound isolated verifier already owns this acceptance run.',
        } } };
      }
      let targetNodeSnapshots = [];
      if ((actor.verifierSession || (superMasterPolicy && superMasterPolicy.verificationMode === 'strict'))
        && rawVerdict === 'escalated' && escalationMeta.blockerCategory === 'host_offline_unreachable') {
        const { hostMap: latestHostMap, nodeMap: latestNodeMap } = await loadNodeAndHostMaps(store);
        const targetIds = Array.isArray(latest.targetHostIds) && latest.targetHostIds.length > 0
          ? latest.targetHostIds
          : [...new Set([
            latest.targetHostId,
            ...(Array.isArray(latest.targets) ? latest.targets.map((target) => target && target.hostId) : []),
            ...Object.keys(latest.nodes || {}),
          ].filter(Boolean))];
        targetNodeSnapshots = targetIds.map((id) => {
          const node = latestNodeMap.get(id) || null;
          const heartbeat = latestHostMap.get(id) || null;
          return node || heartbeat
            ? mergeAgentWithHeartbeat(node, heartbeat, Date.now(), actor.member)
            : { hostId: id, online: false };
        });
      }
      const strictGate = evaluateStrictVerificationGate({
        policy: actor.verifierSession ? { ...superMasterPolicy, verificationMode: 'strict' } : superMasterPolicy,
        workOrder: latest,
        verdict: rawVerdict,
        evidence,
        isSuperMasterSession: Boolean(session.isSuperMaster),
        isSuperMasterCaller: Boolean(actor.delegatedBySuperMaster),
        ...escalationMeta,
        targetNodeSnapshots,
      });
      if (!strictGate.allowed) {
        return { abort: true, result: { strictGate } };
      }
      if (actor.verifierSession && (latest.verificationRunId !== actor.verifierSession.verificationRunId
        || !['preparing', 'verifying'].includes(latest.verificationStatus))) {
        return { abort: true, result: { strictGate: { allowed: false, status: 409, code: 'STALE_VERIFICATION_RUN', error: 'This verification run is no longer active.' } } };
      }
      const prevAttempts = Number(latest.verificationAttempts || 0);
      let nextAttempts = prevAttempts;
      let effectiveVerdict = rawVerdict;
      let escalatedByCircuitBreaker = false;
      const internalDesignReview = rawVerdict === 'rejected' ? readInternalDesignReview(evidence) : null;
      let boundedPivot = false;
      let rootPivot = latest.boundedPivot;
      if (rawVerdict === 'rejected' && internalDesignReview) {
        let root;
        try { root = await loadBoundedPivotRoot(store, latest); } catch (error) {
          console.warn('[super-master] Verification pivot lineage unavailable', error.message);
          return { abort: true, result: { strictGate: {
            allowed: false, status: 409, code: 'PIVOT_LINEAGE_UNAVAILABLE',
            error: 'Cannot verify the original pivot budget. Restore the source record before reworking.',
          } } };
        }
        rootPivot = root.boundedPivot;
        const ownsClaim = rootPivot?.workOrderId === latest.workOrderId && rootPivot?.roomId === latest.roomId
          && rootPivot?.verificationRunId === latest.verificationRunId;
        boundedPivot = canUseBoundedPivot({
          ...latest, boundedPivot: ownsClaim ? { count: 0 } : rootPivot,
        }, internalDesignReview, { isolatedVerifier: Boolean(actor.verifierSession) });
        if (boundedPivot) {
          const pivot = {
            count: 1, design: internalDesignReview.design, alternative: internalDesignReview.alternative,
            at: nowIso, verificationRunId: latest.verificationRunId,
            roomId: latest.roomId, workOrderId: latest.workOrderId,
          };
          if (root.roomId !== latest.roomId || root.workOrderId !== latest.workOrderId) {
            const claimed = await store.mutateWorkOrder(root.roomId, root.workOrderId, (original) => {
              const existingClaim = original.boundedPivot;
              if (existingClaim?.count) {
                return { abort: true, result: {
                  claimed: existingClaim.roomId === pivot.roomId && existingClaim.workOrderId === pivot.workOrderId
                    && existingClaim.verificationRunId === pivot.verificationRunId,
                } };
              }
              return { patch: { boundedPivot: pivot }, result: { claimed: true } };
            });
            boundedPivot = claimed.result?.claimed === true;
            rootPivot = claimed.workOrder?.boundedPivot;
          } else rootPivot = pivot;
        }
      }
      if (rawVerdict === 'rejected') {
        nextAttempts = prevAttempts + 1;
        if (nextAttempts >= MAX_VERIFICATION_REJECTIONS && !boundedPivot) {
          effectiveVerdict = 'escalated';
          escalatedByCircuitBreaker = true;
        }
      }
      return {
        patch: {
          verificationStatus: effectiveVerdict,
          verificationAlertPending: effectiveVerdict === 'escalated',
          verificationEvidence: evidence,
          verificationAttempts: nextAttempts,
          escalationMeta: rawVerdict === 'escalated' ? escalationMeta : null,
          verifiedAt: nowIso,
          ...(rootPivot ? { boundedPivot: rootPivot } : {}),
          ...(actor.verifierSession && effectiveVerdict === 'rejected' ? {
            verificationReworkPending: true, verificationReworkRunId: latest.verificationRunId,
            verificationReworkAppendId: sanitizeId(`app_${latest.verificationRunId}`),
            verificationReworkTurnId: sanitizeId(`tr_${latest.verificationRunId}`),
            verificationReworkEvidence: boundedPivot
              ? `[Bounded Pivot 1/1] Replace the internal design: ${internalDesignReview.alternative}\nPreserve all five lossless invariants; full local/cloud tests and independent readonly Critic VERDICT: PASS are required before delivery.\n${evidence}`
              : evidence,
          } : {}),
          verificationHistory: [...(latest.verificationHistory || []), {
            verdict: effectiveVerdict, evidence: evidence.slice(0, 600), attempt: nextAttempts,
            verificationRunId: latest.verificationRunId || '', at: nowIso,
            isolatedVerifier: Boolean(actor.verifierSession),
            ...(internalDesignReview ? { internalDesignReview } : {}),
            ...(boundedPivot ? { boundedPivot: true } : {}),
          }].slice(-4),
        },
        result: {
          effectiveVerdict,
          nextAttempts,
          escalatedByCircuitBreaker,
        },
      };
    });
    let updatedWo = verification.workOrder;
    const verifyResult = verification.result;

    if (!updatedWo) {
      return { status: 404, jsonBody: { error: '派单记录不存在。', code: 'NOT_FOUND' } };
    }
    if (verifyResult && verifyResult.strictGate) {
      const { status, allowed, ...details } = verifyResult.strictGate;
      return { status, jsonBody: details };
    }
    if (actor.verifierSession) {
      await store.updateSession(actor.verifierSession.sessionId, { archivedAt: nowIso, hidden: true });
      await store.deletePendingTurnsForSession(actor.verifierSession.hostId, actor.verifierSession.sessionId);
    }
    if (verifyResult.effectiveVerdict === 'escalated' && updatedWo.dispatchedBySuperMasterSessionId) {
      await notifyVerificationEscalation(store, updatedWo, sendToGroup);
    }
    if (actor.verifierSession && verifyResult.effectiveVerdict === 'rejected') {
      updatedWo = await returnVerifierRework(store, updatedWo, actor);
      if (updatedWo.verificationStatus === 'escalated') verifyResult.effectiveVerdict = 'escalated';
    }

    const summary = summarizeWorkOrder(updatedWo);
    const isSuperMasterWorkOrder = Boolean(updatedWo.dispatchedBySuperMasterSessionId || session.isSuperMaster);
    const broadcastTasks = [
      sendToGroup({
        group: sessionGroup(sessionId),
        message: buildEnvelope(
          EVENT_TYPES.ROOM_WORK_ORDER,
          { workOrder: updatedWo, summary },
          { sessionId, hostId: actor.hostId || '' },
        ),
      }),
    ];

    if (updatedWo.dispatchedBySuperMasterSessionId && updatedWo.dispatchedBySuperMasterSessionId !== sessionId) {
      broadcastTasks.push(sendToGroup({
        group: sessionGroup(updatedWo.dispatchedBySuperMasterSessionId),
        message: buildEnvelope(EVENT_TYPES.ROOM_WORK_ORDER, { workOrder: updatedWo, summary }, { sessionId: updatedWo.dispatchedBySuperMasterSessionId }),
      }));
    }

    if (!isSuperMasterWorkOrder) {
      const verdictLabelMap = {
        verified: '✅ 验收通过',
        rejected: '🔁 验收驳回（待返工）',
        escalated: '⚠️ 已升级交由人类决策',
      };
      const verdictLabel = verdictLabelMap[verifyResult.effectiveVerdict] || verifyResult.effectiveVerdict;
      const noticeContent = [
        `**工单验收结果 · ${updatedWo.title || '派单任务'}**（${verdictLabel}）`,
        verifyResult.escalatedByCircuitBreaker
          ? `- 熔断提示：累计验收驳回已达 ${verifyResult.nextAttempts} 次上限，自动升级为人工决策。`
          : '',
        `- 核验证据：${evidence.slice(0, 600)}`,
      ].filter(Boolean).join('\n');

      const noticeMsg = await store.appendMessage(sessionId, {
        role: 'system',
        senderType: 'system',
        senderName: 'Super Master 验收',
        content: noticeContent,
        dispatchMeta: {
          workOrderId,
          roomId: sessionId,
          kind: 'work_order_verification',
          verdict: verifyResult.effectiveVerdict,
          summary,
        },
      });
      broadcastTasks.unshift(
        sendToGroup({
          group: sessionGroup(sessionId),
          message: buildEnvelope(
            'session.message',
            { message: noticeMsg },
            { sessionId, hostId: actor.hostId || '' },
          ),
        }),
      );
    }

    await Promise.all(broadcastTasks).catch(() => {});

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: {
        workOrder: updatedWo,
        summary,
        verdict: verifyResult.effectiveVerdict,
        verificationAttempts: verifyResult.nextAttempts,
        escalatedByCircuitBreaker: verifyResult.escalatedByCircuitBreaker,
      },
    };
  }

  return {
    loadSuperMasterPolicy,
    checkSuperMasterPolicyGate,
    triggerSuperMasterWorkOrderVerification,
    handleVerifyWorkOrder,
    returnVerifierRework,
  };
}

module.exports = {
  loadSuperMasterPolicy,
  checkSuperMasterPolicyGate,
  createSuperMasterVerificationHandlers,
};
