import { parseMcpJsonResult } from './deviceMcpClient.mjs';
import { redactLogText } from './logRing.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';

export const DEVICE_REBOOT_TOOL = 'self.reboot';
export const REBOOT_CONFIRM_TTL_MS = 20_000;

const ANNOUNCEMENT = '好的，马上重启设备，稍等十几秒再叫我。';
const speakingWorked = (result) => result?.sentPackets > 0 && !result.ttsMuted && !result.ttsErrors;
const isOpen = (device) => device?.conn?.readyState === 'open';

export function isActionableRebootVoiceCommand(cmd) {
  return cmd.type === 'power' && ['reboot_request', 'reboot_confirm', 'reboot_cancel'].includes(cmd.action);
}

export function resolveRebootConfirmation(device, parse, nowMs = Date.now()) {
  const pending = device.pendingReboot?.expiresAt > nowMs;
  const cmd = parse(pending);
  if (device.rebootPrompt) device.rebootPrompt = null;
  if (device.pendingReboot && (!pending || !(cmd.type === 'power' && ['reboot_confirm', 'reboot_cancel'].includes(cmd.action)))) {
    device.pendingReboot = null;
  }
  return cmd;
}

function failure(error, extra) {
  return { ok: false, error, ...extra };
}

export function createDeviceRebootHardware({ mcpClient, stopPulse, logger }) {
  const knownSupported = new WeakSet();
  const unsupported = () => failure('Firmware does not expose self.reboot.', { unsupported: true });

  async function checkDeviceRebootSupport(device, opts) {
    if (opts?.signal?.aborted) return failure('Device reboot aborted.');
    if (!isOpen(device)) return failure('Device is not connected.');
    if (!device.mcpSupported) return unsupported();
    if (knownSupported.has(device) || device.mcpTools?.has(DEVICE_REBOOT_TOOL)) return { ok: true };
    try {
      // Xiaozhi hides user-only tools from the default list, not from tools/call.
      const tools = await mcpClient.listTools(device, { ...opts, withUserTools: true, cacheTools: false });
      if (!tools.includes(DEVICE_REBOOT_TOOL)) return unsupported();
      knownSupported.add(device);
      return { ok: true };
    } catch (err) {
      const detail = redactLogText(err?.message || String(err), 160);
      if (err?.code !== 'ABORTED') logger?.warn?.(`[stackchan-gateway] Reboot discovery failed (${device.id}): ${detail}`);
      return failure(detail);
    }
  }

  async function rebootDevice(device, { timeoutMs, signal } = {}) {
    const support = await checkDeviceRebootSupport(device, { timeoutMs, signal });
    if (!support.ok) return support;
    if (signal?.aborted) return failure('Device reboot aborted.');
    stopPulse(device);
    try {
      // Aborting voice playback cannot take back an already-sent hardware command.
      const raw = await mcpClient.callTool(device, DEVICE_REBOOT_TOOL, {}, { timeoutMs });
      if (raw !== true && parseMcpJsonResult(raw) !== true) return failure('Device did not acknowledge the reboot.');
      return { ok: true, delivery: 'acknowledged' };
    } catch (err) {
      // Only a call cleared by the device disconnect counts as dispatched, not a closed socket at send time.
      if (err?.code === 'DEVICE_DISCONNECTED') return { ok: true, delivery: 'disconnected' };
      const detail = redactLogText(err?.message || String(err), 160);
      if (err?.code !== 'ABORTED') logger?.warn?.(`[stackchan-gateway] Device reboot not acknowledged (${device.id}): ${detail}`);
      if (err?.code === 'MCP_TOOL_ERROR' && /unknown tool|tool not found/i.test(detail)) return unsupported();
      return failure(detail, err?.code === 'MCP_TIMEOUT' ? { uncertain: true } : undefined);
    }
  }

  return { checkDeviceRebootSupport, rebootDevice };
}

export function createDeviceRebootController({ devices, getPreservedDevices, hardwareCtrl, deviceHealth, speakToDevice, logger }) {
  const inFlight = new Set();
  const receipt = (deviceId, reboot) => ({
    scope: 'device', deviceId,
    previousWifi: { channel: reboot?.beforeChannel ?? null, rssi: reboot?.beforeRssi ?? null },
  });

  async function requestDeviceReboot(device, { source, requestedBy = '', reason = '', announce = true, signal } = {}) {
    const base = receipt(device.id);
    const isCurrent = () => isOpen(device) && (!devices || devices.get(device.id) === device);
    if (inFlight.has(device.id) || device.sleepTransition || device.powerTransitionUntil > Date.now()) {
      return { ...base, ...failure('A device power transition is already in progress.') };
    }
    if (signal?.aborted || !isCurrent()) return { ...base, ...failure('Device reboot interrupted before dispatch.') };
    inFlight.add(device.id);
    device.rebootPrompt = null;
    device.pendingReboot = null;
    const previousTransition = device.powerTransitionUntil;
    let transitionUntil;
    let reboot;
    let result;
    let dispatched = false;
    try {
      result = await hardwareCtrl.checkDeviceRebootSupport(device, { signal });
      if (!result.ok) return { ...base, ...result };
      if (signal?.aborted || !isCurrent() || device.sleepTransition || device.powerTransitionUntil !== previousTransition) {
        return { ...base, ...failure('Device reboot interrupted during capability discovery.') };
      }
      transitionUntil = device.powerTransitionUntil = Date.now() + 30_000;
      if (announce) {
        const speech = await speakToDevice(device, ANNOUNCEMENT, { signal });
        if (!speakingWorked(speech)) return { ...base, ...failure('Device reboot announcement was not played.') };
      }
      if (signal?.aborted || !isCurrent() || device.sleepTransition || device.powerTransitionUntil !== transitionUntil) {
        return { ...base, ...failure('Device reboot interrupted before dispatch.') };
      }
      reboot = deviceHealth.recordDeviceReboot({ deviceId: device.id, source, requestedBy, reason });
      result = await hardwareCtrl.rebootDevice(device, { signal });
      dispatched = result.ok || result.uncertain === true;
      return { ...receipt(device.id, reboot), ...result };
    } catch (err) {
      const detail = redactLogText(err?.message || String(err), 160);
      logger?.warn?.(`[stackchan-gateway] Device reboot failed (${device.id}): ${detail}`);
      return { ...receipt(device.id, reboot), ...failure(detail) };
    } finally {
      if (transitionUntil && device.powerTransitionUntil === transitionUntil) {
        device.powerTransitionUntil = dispatched ? Date.now() + 5000 : 0;
      }
      inFlight.delete(device.id);
      if (reboot) deviceHealth.finishDeviceReboot(reboot, result);
    }
  }

  function controlDeviceReboot({ deviceId = '', announce = true, reason = '' } = {}, source) {
    const base = receipt(typeof deviceId === 'string' ? deviceId.trim() : '');
    if (typeof deviceId !== 'string' || typeof announce !== 'boolean' || typeof reason !== 'string') {
      return { ...base, ...failure('Expected optional deviceId and reason strings and an announce boolean.') };
    }
    if (deviceId && !base.deviceId) return { ...base, ...failure('deviceId cannot be whitespace.') };
    const connected = Array.from(devices.values()).filter(isOpen);
    const connectedIds = new Set([...connected.map((candidate) => candidate.id), ...(getPreservedDevices?.() || []).map((candidate) => candidate.deviceId)]);
    const device = base.deviceId ? connected.find((candidate) => candidate.id === base.deviceId) : connected[0];
    if (!base.deviceId && connectedIds.size > 1) return { ...base, ...failure('Specify deviceId when multiple devices are connected.') };
    if (!device && connectedIds.size && (!base.deviceId || connectedIds.has(base.deviceId))) {
      return { ...base, ...failure('Device is on a draining gateway. Try again after handoff.') };
    }
    if (!device) return { ...base, ...failure('No matching StackChan device is connected.') };
    return requestDeviceReboot(device, { source, reason, announce });
  }

  return { requestDeviceReboot, controlDeviceReboot };
}

export async function executeDeviceRebootVoice(action, {
  device, signal, speakerMatch, speakerProfiles, hardwareCtrl, requestDeviceReboot, resumeAutoListening, setIdle,
}, say, getNow) {
  const canReply = () => !signal?.aborted && isOpen(device);
  if (!canReply()) return true;
  const pending = device.pendingReboot;
  device.pendingReboot = null;
  let prompt;
  let dispatched = false;
  let uncertain = false;
  try {
    if (action === 'reboot_inactive' || (action !== 'reboot_request' && !(pending?.expiresAt > getNow().getTime()))) {
      await say('没有正在等待确认的重启请求。');
      return true;
    }
    if (action === 'reboot_cancel') {
      await say('好的，已取消重启。');
      return true;
    }
    const info = speakerProfiles?.getInfo?.();
    if (info?.profileCount > 0 && info.gatePolicy !== 'off' && (speakerMatch?.matched !== true || speakerMatch.sticky)) {
      await say('为了防止误触，只有已登记的家人才能语音重启设备哦。');
      return true;
    }
    if (action === 'reboot_request') {
      if (device.powerTransitionUntil > Date.now()) return true;
      prompt = device.rebootPrompt = {};
      const stillPrompting = () => canReply() && device.rebootPrompt === prompt;
      const support = await hardwareCtrl.checkDeviceRebootSupport(device, { timeoutMs: 1500, signal });
      if (!stillPrompting()) return true;
      if (!support.ok) {
        await say(support.unsupported ? '当前固件暂不支持重启设备。' : '暂时无法检查设备能否重启，请稍后再试。');
        return true;
      }
      const speech = await say('确定要重启小机器人设备吗？重启大概需要十几秒并会重新连接 Wi-Fi，请说确认重启或取消。');
      if (speakingWorked(speech) && stillPrompting()) {
        device.pendingReboot = { expiresAt: getNow().getTime() + REBOOT_CONFIRM_TTL_MS, requestedBy: speakerMatch?.speakerName || '' };
      }
      return true;
    }
    const result = await requestDeviceReboot(device, { source: 'voice', requestedBy: pending.requestedBy, signal });
    dispatched = result.ok;
    uncertain = result.uncertain;
    if (dispatched) return { handled: true, closedDevice: true };
    if (canReply()) {
      if (uncertain) await say('暂时无法确认设备是否已重启，请稍等并检查设备是否重新上线。');
      else await say(result.unsupported ? '当前固件暂不支持重启设备。' : '没能确认重启指令已发送，请稍后再试。');
    }
    return true;
  } finally {
    const ownsFeedback = !device.rebootPrompt || device.rebootPrompt === prompt;
    if (prompt && device.rebootPrompt === prompt) device.rebootPrompt = null;
    if (ownsFeedback && !dispatched && canReply() && (uncertain || !(device.powerTransitionUntil > Date.now()))) {
      if (isContinuousListen(device.mode)) resumeAutoListening?.(device);
      else setIdle?.();
    }
  }
}
