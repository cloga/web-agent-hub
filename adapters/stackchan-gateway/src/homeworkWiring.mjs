import { createOnnxPostureDetector, calibratePostureBaseline } from './onnxPosture.mjs';
import { createHomeworkController, parseVlmPostureVerdict } from './homeworkBridge.mjs';

const VLM_POSTURE_PROMPT =
  '仅根据这张书桌画面判断孩子写作业状态，不要说多余的话，严格返回一行 JSON：'
  + '{"status":"focused|slouching|distracted|away","reason":"简短原因"}。'
  + '正常低头写字、看书或画画算 focused；明显趴桌、脸贴近桌面或严重歪头算 slouching；'
  + '手拿或低头看手机/平板/玩具/课外书或明显东张西望算 distracted；不在座位算 away。';

export function createGatewayHomeworkIntegration({
  options = {},
  env = process.env,
  devices,
  visionBuffer,
  hardwareCtrl,
  speak,
  stage,
  audioFocus,
  AUDIO_CHANNELS,
  hubClient,
  sessionRouter,
  resolveTargetSession,
  unbindWerewolf,
  schedulePostTurn,
  logger = console,
} = {}) {
  const postureDetector = options.postureDetector || createOnnxPostureDetector({
    modelPath: options.postureModelPath ?? env.STACKCHAN_POSTURE_MODEL,
    modelDir: options.postureModelDir ?? env.STACKCHAN_POSTURE_MODEL_DIR,
    enabled: options.onnxPosture ?? (env.STACKCHAN_ONNX_POSTURE !== 'false'),
    logger,
  });

  let focusHandle = null;
  const releaseFocus = (reason = 'stop') => {
    if (focusHandle) {
      focusHandle.release(reason);
      focusHandle = null;
    }
  };

  async function captureFrame({ fresh = false } = {}) {
    if (typeof options.captureHomeworkFrame === 'function') {
      return options.captureHomeworkFrame({ fresh: Boolean(fresh) });
    }
    if (!fresh) {
      const recent = visionBuffer?.sampleFrames?.({ seconds: 4, maxFrames: 1 }) || [];
      if (recent.length > 0 && recent[0]?.data) return recent[0].data;
    }
    const targets = Array.from(devices?.values?.() || []).filter((d) => d?.conn?.readyState === 'open');
    if (targets.length === 0 || !targets[0].mcpSupported) return null;
    const dev = targets[0];
    const startedAt = Date.now();
    dev.capturingPhotoCount = (dev.capturingPhotoCount || 0) + 1;
    try {
      const triggered = hardwareCtrl?.requestMcpPhoto?.(dev, 'Homework posture check');
      if (!triggered) return null;
      const frames = await visionBuffer.waitForFrame(startedAt, { seconds: 6, maxFrames: 1, timeoutMs: 5000, deviceId: dev.id });
      return frames[0]?.data || null;
    } catch {
      return null;
    } finally {
      dev.capturingPhotoCount = Math.max(0, (dev.capturingPhotoCount || 1) - 1);
    }
  }

  async function verifyWithVlm(jpegBuffer, { strictness = 'balanced', localHint = '' } = {}) {
    if (typeof options.verifyHomeworkWithVlm === 'function') {
      return options.verifyHomeworkWithVlm(jpegBuffer, { strictness, localHint });
    }
    if (!jpegBuffer) {
      return { status: 'unknown', reason: 'vlm_unavailable' };
    }

    const hintLine = localHint ? `\n本地初筛提示：${localHint}（严格度：${strictness}）` : '';
    const prompt = `${VLM_POSTURE_PROMPT}${hintLine}`;
    let visionUnconfigured = false;

    if (typeof hubClient?.analyzeVision === 'function') {
      let visionRes;
      try {
        visionRes = await hubClient.analyzeVision({
          imageBuffer: jpegBuffer,
          mimeType: 'image/jpeg',
          prompt,
          responseFormat: 'json',
          featureTag: 'homework_posture',
          maxTokens: 160,
          timeoutMs: 12_000,
        });
      } catch (err) {
        logger?.warn?.(`[stackchan-gateway] homework vision analyze error: ${err?.message || err}`);
        return { status: 'unknown', reason: 'vision_http_error' };
      }

      if (visionRes?.ok) {
        if (visionRes.parsedJson && typeof visionRes.parsedJson === 'object' && !Array.isArray(visionRes.parsedJson)) {
          const parsedVerdict = parseVlmPostureVerdict(JSON.stringify(visionRes.parsedJson));
          if (parsedVerdict.status !== 'unknown' || !visionRes.text) {
            return parsedVerdict;
          }
        }
        return parseVlmPostureVerdict(visionRes.text || '');
      }

      const status = Number(visionRes?.status || 0);
      const code = String(visionRes?.code || '').trim();
      const isGovernanceBlock = code === 'CAPABILITY_RATE_LIMITED' || code === 'CAPABILITY_BUDGET_EXCEEDED';
      const canFallbackToLegacy = !isGovernanceBlock && (
        code === 'VISION_NOT_CONFIGURED'
        || status === 404
        || status === 405
        || status === 501
      );

      if (!canFallbackToLegacy) {
        const reason = code || `vision_http_${status || 'error'}`;
        logger?.warn?.(`[stackchan-gateway] homework vision analyze failed (${status || 'network'}): ${reason}${visionRes?.error ? ` - ${visionRes.error}` : ''}`);
        return { status: 'unknown', reason };
      }
      visionUnconfigured = true;
    }

    if (typeof hubClient?.uploadAttachment !== 'function' || typeof hubClient?.sendTurn !== 'function') {
      return { status: 'unknown', reason: visionUnconfigured ? 'vision_not_configured' : 'vlm_unavailable' };
    }
    const resolved = await resolveTargetSession();
    if (!resolved?.ok || !resolved.sessionId) return { status: 'unknown', reason: 'no_session' };
    const cb = typeof sessionRouter?.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
    const attachment = await hubClient.uploadAttachment(resolved.sessionId, {
      buffer: jpegBuffer,
      filename: `homework-check-${Date.now()}.jpg`,
      mime: 'image/jpeg',
    });
    const { turnId } = await hubClient.sendTurn(resolved.sessionId, {
      prompt,
      attachments: [attachment],
      executionMode: 'no_tools',
      ...(cb?.model ? { model: cb.model } : {}),
      ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
    });
    if (!turnId || typeof hubClient?.waitForTurnReply !== 'function') {
      return { status: 'unknown', reason: 'no_turn' };
    }
    const reply = await hubClient.waitForTurnReply(resolved.sessionId, turnId, { timeoutMs: 15_000 });
    return parseVlmPostureVerdict(reply?.content || '');
  }

  async function postParentSummary(summaryText, snapshot) {
    if (typeof options.postHomeworkSummary === 'function') {
      return options.postHomeworkSummary(summaryText, snapshot);
    }
    if (!summaryText || typeof hubClient?.sendTurn !== 'function') return { ok: false, skipped: true };
    const resolved = await resolveTargetSession();
    if (!resolved?.ok || !resolved.sessionId) return { ok: false, skipped: true };
    const cb = typeof sessionRouter?.getComputeBinding === 'function' ? sessionRouter.getComputeBinding() : null;
    await hubClient.sendTurn(resolved.sessionId, {
      prompt: `[StackChan 陪写作业家长小结] 请直接简短确认已收到以下陪读记录，不要改写数据或追问：\n\n${summaryText}`,
      executionMode: 'no_tools',
      ...(cb?.model ? { model: cb.model } : {}),
      ...(cb?.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}),
    });
    return { ok: true };
  }

  const hasVlm = typeof options.verifyHomeworkWithVlm === 'function'
    || typeof hubClient?.analyzeVision === 'function'
    || (typeof hubClient?.uploadAttachment === 'function' && typeof hubClient?.sendTurn === 'function');

  const slouchPreAlertVlmVerify = options.slouchPreAlertVlmVerify
    ?? (String(env.STACKCHAN_HOMEWORK_SLOUCH_VLM_VERIFY ?? '').trim().toLowerCase() !== 'false');
  const rawAuditMs = options.vlmAuditIntervalMs ?? env.STACKCHAN_HOMEWORK_VLM_AUDIT_MS;
  const parsedAuditMs = rawAuditMs !== undefined && rawAuditMs !== null && String(rawAuditMs).trim() !== ''
    ? Number(rawAuditMs)
    : undefined;
  const vlmAuditIntervalMs = Number.isFinite(parsedAuditMs) ? Math.max(0, parsedAuditMs) : undefined;

  const controller = createHomeworkController({
    speakItem: ({ text, emotion = 'happy', signal = null }) => speak({ text, emotion, signal, skipFeedbackState: true }),
    setLed: (rgb) => hardwareCtrl?.setLed?.(rgb),
    captureFrame,
    postureDetector,
    calibrateBaseline: calibratePostureBaseline,
    verifyWithVlm: hasVlm ? verifyWithVlm : null,
    postParentSummary,
    onStateChange: (snapshot) => {
      stage?.updateHomework?.(snapshot);
    },
    getFocusSignal: () => audioFocus?.getActiveSignal?.(AUDIO_CHANNELS.CONTENT) || null,
    slouchPreAlertVlmVerify,
    ...(vlmAuditIntervalMs !== undefined ? { vlmAuditIntervalMs } : {}),
    ...(options.homework && typeof options.homework === 'object' ? options.homework : {}),
    logger,
  });

  async function startHomework(opts = {}) {
    if (typeof unbindWerewolf === 'function') unbindWerewolf();
    if (!focusHandle && audioFocus && AUDIO_CHANNELS) {
      focusHandle = audioFocus.acquire(AUDIO_CHANNELS.CONTENT, {
        owner: 'homework',
        onFocusChange: (focus) => controller.setFocusPaused(focus !== 'foreground'),
      });
      controller.setFocusPaused(focusHandle.getFocus() !== 'foreground');
    }
    const res = await controller.start(opts);
    if (!controller.isActive()) releaseFocus('start_aborted');
    return res;
  }

  async function stopHomework(opts = {}) {
    const res = await controller.stop(opts);
    releaseFocus('stop');
    schedulePostTurn?.('homework_end');
    return res;
  }

  async function controlHomework({ action = '', ...rest } = {}) {
    const clean = String(action || '').trim().toLowerCase();
    switch (clean) {
      case 'start':
        return startHomework(rest);
      case 'pause':
        return controller.pause();
      case 'resume': {
        const st = controller.getState();
        if (st.phase === 'break') return controller.startNextFocus(rest);
        return controller.resume();
      }
      case 'break':
        return controller.startBreak(rest);
      case 'calibrate':
      case 'recalibrate':
        return controller.recalibrate();
      case 'stop':
        return stopHomework(rest);
      default:
        return { ok: false, error: `Unsupported homework action: ${clean || '(empty)'}. Expected start|pause|resume|break|calibrate|stop.` };
    }
  }

  async function handleHttpControl(method, pathname, body) {
    if (method === 'GET' && pathname === '/control/homework') {
      return { handled: true, result: { ok: true, ...controller.getState() } };
    }
    if (method === 'POST' && pathname === '/control/homework/start') {
      return { handled: true, result: await startHomework(body || {}) };
    }
    if (method === 'POST' && pathname === '/control/homework/control') {
      return { handled: true, result: await controlHomework(body || {}) };
    }
    return { handled: false };
  }

  function destroy() {
    releaseFocus('shutdown');
    controller.destroy();
    if (typeof postureDetector?.close === 'function') {
      void Promise.resolve(postureDetector.close()).catch(() => {});
    }
  }

  return {
    controller,
    postureDetector,
    isActive: () => controller.isActive(),
    getState: () => controller.getState(),
    getPromptHint: () => controller.getPromptHint(),
    recordQuestion: (q) => controller.recordQuestion(q),
    startHomework,
    stopHomework,
    controlHomework,
    handleHttpControl,
    destroy,
  };
}
