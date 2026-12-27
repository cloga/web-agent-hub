import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage, buildMcpRequest } from './protocol.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';
import { sendDownlinkAudio } from './audioCodec.mjs';

export function createVolumeController({ initialVolume = 70, devices } = {}) {
  const hasExplicit = initialVolume !== '' && initialVolume !== null && initialVolume !== undefined && typeof initialVolume !== 'boolean';
  const parsed = hasExplicit ? Number(initialVolume) : NaN;
  let volume = Number.isFinite(parsed) ? Math.max(0, Math.min(100, Math.round(parsed))) : 70;
  let seq = 1;
  const syncDevice = (device, vol = volume) => {
    if (device?.mcpSupported && device?.conn?.readyState === 'open') {
      device.conn.sendJson(buildMcpRequest(seq++, 'tools/call', { name: 'self.audio_speaker.set_volume', arguments: { volume: vol } }));
      return true;
    }
    return false;
  };
  return {
    getVolume: () => volume,
    syncDevice,
    setVolume(rawVolume) {
      const num = Number(rawVolume);
      if (rawVolume === '' || rawVolume === null || rawVolume === undefined || !Number.isFinite(num)) {
        return { ok: false, error: 'volume must be a number between 0 and 100.' };
      }
      volume = Math.max(0, Math.min(100, Math.round(num)));
      let syncedDevices = 0;
      if (devices) { for (const dev of devices.values()) { if (syncDevice(dev, volume)) syncedDevices += 1; } }
      return { ok: true, volume, syncedDevices };
    },
  };
}

export async function speakToDevice(
  device,
  text,
  {
    emotion = 'neutral',
    style = '',
    voice = '',
    volume = null,
    audio = null,
    pan = null,
    signal = null,
    speechProvider = null,
    audioCodec = null,
    downlinkPacing = true,
    downlinkPrebufferFrames = 3,
    lastDiagnostics = null,
    logger = console,
  } = {},
) {
  const cleanText = String(text || '').trim();
  const preAudio = Buffer.isBuffer(audio) ? audio : (audio instanceof Uint8Array ? Buffer.from(audio) : null);
  const hasPreAudio = Boolean(preAudio && preAudio.length > 0);
  const { sentences } = hasPreAudio ? { sentences: [] } : extractSpokenSentences(cleanText);
  const items = hasPreAudio ? [cleanText] : (sentences.length > 0 ? sentences : [cleanText].filter(Boolean));
  if (items.length === 0 && !hasPreAudio) return { spokenSentences: 0, sentPackets: 0 };

  if (pan !== undefined && pan !== null && Number.isFinite(Number(pan)) && device?.usesStackChanFrames !== false) {
    device.conn.sendBinary(encodeStackChanFrame(STACKCHAN_MSG.CONTROL_MOTION, { pan: Number(pan) }));
  }
  if (emotion) device.conn.sendJson(buildEmotionMessage(emotion));
  device.conn.sendJson(buildTtsState('start'));

  let spokenSentences = 0;
  let sentPackets = 0;
  const downlinkOpts = {
    encodeFrame: encodeStackChanFrame,
    opusMsgType: STACKCHAN_MSG.OPUS,
    codec: audioCodec,
    volume,
    signal,
    logger,
    pacing: downlinkPacing,
    prebufferFrames: downlinkPrebufferFrames,
  };
  try {
    if (hasPreAudio) {
      if (!signal?.aborted && device.conn.readyState === 'open') {
        device.conn.sendJson(buildTtsState('sentence_start', cleanText));
        sentPackets += await sendDownlinkAudio(device, preAudio, downlinkOpts);
        device.conn.sendJson(buildTtsState('sentence_end', cleanText));
        spokenSentences = 1;
      }
    } else {
      const synthOpts = voice ? { style, voice } : { style };
      for (const sentence of items) {
        if (signal?.aborted || device.conn.readyState !== 'open') break;
        device.conn.sendJson(buildTtsState('sentence_start', sentence));
        if (speechProvider?.configured && typeof speechProvider.synthesize === 'function') {
          try {
            const synth = await speechProvider.synthesize(sentence, synthOpts);
            if (signal?.aborted || device.conn.readyState !== 'open') break;
            if (synth?.audio?.length > 0) {
              sentPackets += await sendDownlinkAudio(device, synth.audio, downlinkOpts);
            }
          } catch (err) {
            if (lastDiagnostics) lastDiagnostics.lastError = String(err?.message || err).slice(0, 200);
            logger.warn?.(`[stackchan-gateway] TTS synthesis failed: ${err?.message || err}`);
          }
        }
        if (signal?.aborted || device.conn.readyState !== 'open') break;
        device.conn.sendJson(buildTtsState('sentence_end', sentence));
        spokenSentences += 1;
      }
    }
  } finally {
    if (sentPackets > 0) {
      device.downlinkPackets = (device.downlinkPackets || 0) + sentPackets;
      if (lastDiagnostics) {
        lastDiagnostics.lastTtsPackets = sentPackets;
        lastDiagnostics.lastTtsAt = new Date().toISOString();
      }
    }
    if (device.conn.readyState === 'open') {
      device.conn.sendJson(buildTtsState('stop'));
      device.conn.sendJson(buildEmotionMessage('neutral'));
    }
  }
  return { spokenSentences, sentPackets };
}
