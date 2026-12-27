import { STACKCHAN_MSG, encodeStackChanFrame, buildTtsState, buildEmotionMessage } from './protocol.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';
import { sendDownlinkAudio } from './audioCodec.mjs';

export async function speakToDevice(
  device,
  text,
  {
    emotion = 'neutral',
    style = '',
    voice = '',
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
