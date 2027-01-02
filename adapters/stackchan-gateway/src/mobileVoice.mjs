import { safeTokenEqual } from './httpSecurity.mjs';
import { normalizeAsrCircuitProvider } from './asrCircuitBreaker.mjs';
import { highpassOnlyPcm16 } from './audioFrontend.mjs';
import { wrapPcm16AsWav } from './speech.mjs';
import { classifyEmptyStream, isNonRetriableAsrError } from './speechErrors.mjs';
import { resolveRestFallbackProvider } from './streamingAsr.mjs';
import { resolveTurnExecutionOptions } from './speedPresets.mjs';
import { waitForVoiceTurnReply } from './streamingTurnWait.mjs';
import {
  buildVoiceTurnPrompt, computeStreamingFinalTail, extractSpokenSentences,
  isRealToolExecutionEvent, splitCompletedStreamingSentences,
} from './spokenFilter.mjs';

const PCM = Object.freeze({ format: 'pcm16', sample_rate: 16000, channels: 1 });
const ASR_INPUT = Object.freeze({ audioFormat: 'pcm16', audioSampleRate: 16000, audioChannels: 1 });
const MAX_CLIENTS = 8;
const MAX_SECONDS = 60;
const MAX_BYTES = MAX_SECONDS * PCM.sample_rate * 2;

export function checkMobileWsAuth(req, url, { mobileToken = '', controlToken = '' } = {}) {
  const expected = mobileToken.trim() || controlToken.trim();
  if (!expected || url.searchParams.has('token')) return false;
  const auth = req.headers.authorization;
  const mobile = req.headers['x-mobile-token'];
  if (auth !== undefined && mobile !== undefined) return false;
  const token = typeof auth === 'string' ? /^Bearer +(\S+)$/i.exec(auth)?.[1] : mobile;
  return safeTokenEqual(token, expected);
}

function releaseAudio(turn) {
  turn.pcm?.fill(0, 0, turn.bytes);
  turn.pcm = null;
  turn.wav?.fill(0);
  turn.wav = null;
}

function isAsrAbort(value) {
  return value?.reason === 'aborted' || value?.name === 'AbortError'
    || value?.code === 'ABORT_ERR' || value?.errorCode === 'ABORT_ERR';
}

function streamFailure(session, err, result) {
  return {
    provider: normalizeAsrCircuitProvider(session?.backend || result?.provider || err?.provider),
    aborted: isAsrAbort(err) || isAsrAbort(result),
    recoveryAttempted: Boolean(result?.metrics?.fallbackUsed || err?.metrics?.fallbackUsed),
    permanent: isNonRetriableAsrError(err, result),
  };
}

function recognizedText(turn, result) {
  turn.unsafeAudio = Boolean(result.speakerCount > 1 || result.multiSpeaker || result.mixedSpeakers
    || result.backgroundNoise || result.isAmbient);
  return (result.text || '').trim();
}

async function recognize(turn, speechProvider, audioFrontend) {
  const { signal } = turn.controller;
  try {
    if (!turn.bytes) {
      turn.asr?.abort();
      return '';
    }
    let failure = turn.streamFailure;
    let suspectedEmpty = false;
    if (turn.asr) {
      let result;
      try {
        result = await turn.asr.finish({ signal });
      } catch (err) {
        failure = streamFailure(turn.asr, err);
        if (!signal.aborted) turn.asr.abort();
      }
      signal.throwIfAborted();
      const empty = classifyEmptyStream(result, failure, { audioDurationMs: turn.bytes * 500 / PCM.sample_rate });
      if ((result?.ok && result.text?.trim()) || empty === 'silence') {
        const provider = normalizeAsrCircuitProvider(result.provider || turn.asr.backend);
        if (provider) speechProvider.recordAsrSuccess?.(provider);
        return result.ok ? recognizedText(turn, result) : '';
      }
      suspectedEmpty = empty === 'suspected';
      failure ??= streamFailure(turn.asr, null, result);
    }
    if (failure?.aborted) throw new Error('Recognition ended');
    const mode = speechProvider.getAsrProvider?.() || speechProvider.getProvider?.() || speechProvider.provider;
    const fallback = mode === 'azure' && !suspectedEmpty ? 'azure' : resolveRestFallbackProvider(speechProvider, mode);
    if (suspectedEmpty && (!fallback || failure.recoveryAttempted)) return '';
    // A permanent Volcengine failure forbids replay there, not a separate eligible Azure request.
    const crossProvider = mode === 'auto' && failure?.provider === 'volcengine' && fallback === 'azure';
    const terminal = failure?.recoveryAttempted || (failure?.permanent && !crossProvider);
    if (!suspectedEmpty && failure?.provider && (terminal || failure.provider !== fallback)) {
      speechProvider.recordAsrFailure?.(failure.provider, new Error('Streaming recognition failed'));
    }
    if (terminal) throw new Error('Recognition failed');
    if (mode === 'volcengine' || (mode === 'auto' && !fallback)) throw new Error('REST unavailable');
    const input = turn.pcm.subarray(0, turn.bytes);
    const opts = { sampleRate: PCM.sample_rate };
    const processed = suspectedEmpty
      ? highpassOnlyPcm16(audioFrontend, input, opts)
      : audioFrontend?.processUtterancePcm16(input, opts)?.pcm;
    turn.wav = wrapPcm16AsWav(processed ?? input);
    turn.pcm.fill(0, 0, turn.bytes);
    turn.pcm = null;
    try {
      const transcript = await speechProvider.transcribe(turn.wav, {
        contentType: 'audio/wav; codecs=audio/pcm; samplerate=16000', signal,
        ...(fallback ? { provider: fallback } : {}),
      });
      signal.throwIfAborted();
      const text = recognizedText(turn, transcript);
      if (fallback && (!suspectedEmpty || text)) speechProvider.recordAsrSuccess?.(fallback);
      return text;
    } catch (err) {
      if (fallback && !signal.aborted && !isAsrAbort(err)) {
        speechProvider.recordAsrFailure?.(fallback, new Error('REST recognition failed'));
      }
      throw err;
    }
  } finally {
    turn.asr = null;
    releaseAudio(turn);
  }
}

async function speakSentence(turn, sentence, speechProvider, send, sendBinary) {
  const { signal } = turn.controller;
  signal.throwIfAborted();
  const stream = turn.format !== 'mp3'
    && await speechProvider.synthesizeStream?.(sentence, { sampleRate: PCM.sample_rate, signal });
  if (signal.aborted) {
    await stream?.chunks?.return?.();
    return;
  }
  if (stream?.chunks) {
    const sampleRate = stream.sampleRate ?? PCM.sample_rate;
    if (![16000, 24000].includes(sampleRate) || (stream.channels ?? 1) !== 1) {
      await stream.chunks.return?.();
      throw new Error('Unsupported speech format');
    }
    send({ type: 'tts_start', ...PCM, sample_rate: sampleRate, sentence });
    let sent = false;
    for await (const chunk of stream.chunks) {
      signal.throwIfAborted();
      if (!chunk.length) continue;
      sendBinary(chunk);
      sent = true;
    }
    if (!sent) throw new Error('Empty speech stream');
  } else {
    const { audio, contentType = 'audio/mpeg' } = await speechProvider.synthesize(sentence, { outputFormat: 'mp3', signal });
    signal.throwIfAborted();
    if (!audio?.length || !/^audio\/(?:mpeg|mp3)(?:;|$)/i.test(contentType)) throw new Error('Invalid MP3');
    send({ type: 'tts_start', format: 'mp3', mime: contentType, sample_rate: 24000, channels: 1, sentence });
    sendBinary(audio);
  }
  if (!signal.aborted) send({ type: 'tts_end', sentence });
}

function createMobileSpeaker(turn, speechProvider, send, sendBinary, fail) {
  const { signal } = turn.controller;
  let queued = Promise.resolve();
  let received = '', pending = '', epoch, defer = false;
  function enqueue(raw) {
    for (const sentence of extractSpokenSentences(raw).sentences) {
      queued = queued.then(() => speakSentence(turn, sentence, speechProvider, send, sendBinary))
        .catch(() => fail(turn, 'tts_failed'));
    }
  }
  return {
    notifyTool(event) {
      if (isRealToolExecutionEvent(event)) defer = true;
    },
    pushDelta({ delta, textEpoch = 0, archivedText, textEnd }) {
      if (signal.aborted || defer) return;
      epoch ??= textEpoch;
      // Do not read out intermediate tool commentary or a reply joined mid-sentence.
      if (archivedText !== undefined || textEpoch !== epoch || textEnd > received.length + (delta?.length ?? 0)) {
        defer = true;
        return;
      }
      if (typeof delta !== 'string' || !delta) return;
      received += delta;
      send({ type: 'reply_delta', delta });
      const { readyRaw, remainder } = splitCompletedStreamingSentences(pending + delta);
      pending = remainder;
      if (readyRaw) enqueue(readyRaw);
    },
    async finish(content) {
      const tail = !received || defer ? content : computeStreamingFinalTail(received, content);
      if (tail) send({ type: 'reply_delta', delta: tail });
      enqueue(defer || !received ? content : pending + tail);
      await queued;
    },
  };
}

export function createMobileVoiceController({
  sessionRouter, hubClient, speechProvider, streamingAsr, audioFrontend, resolveTargetSession,
  stopVoiceTurn, e2eTelemetry, deepModel, voicePromptHint = true, logger, isDraining = () => false,
} = {}) {
  const mobileClients = new Map();

  function handleWsConnection(conn) {
    if (mobileClients.size >= MAX_CLIENTS) return conn.close(1013, 'Mobile capacity reached');
    const client = { format: '', turn: null };
    mobileClients.set(conn, client);
    function send(msg) {
      if (conn.sendJson(msg) === false) conn.close(1011, 'Mobile output stalled');
    }
    function sendBinary(chunk) {
      if (conn.sendBinary(chunk) === false) conn.close(1011, 'Mobile output stalled');
    }
    function error(code) {
      send({ type: 'error', code, message: code.replaceAll('_', ' ') });
    }
    function cancel() {
      const turn = client.turn;
      if (!turn) return;
      client.turn = null;
      clearTimeout(turn.timer);
      turn.controller.abort();
      turn.asr?.abort();
      releaseAudio(turn);
      if (turn.turnId) void stopVoiceTurn(turn.sessionId, turn.turnId, 'voice_barge_in');
    }
    function fail(turn, code) {
      if (client.turn !== turn) return;
      cancel();
      error(code);
    }
    client.cancel = cancel;
    conn.once('close', () => {
      mobileClients.delete(conn);
      cancel();
    });

    function begin() {
      if (isDraining()) return error('gateway_draining');
      if (client.turn) return error('turn_busy');
      const turn = {
        listening: true, controller: new AbortController(), format: client.format,
        pcm: Buffer.alloc(MAX_BYTES), bytes: 0, asr: null,
      };
      client.turn = turn;
      turn.timer = setTimeout(() => fail(turn, 'audio_limit'), MAX_SECONDS * 1000);
      turn.timer.unref?.();
      try {
        if (streamingAsr?.isAvailable()) {
          turn.asr = streamingAsr.startSession(ASR_INPUT, {
            capture: null,
            onPartial(text) {
              if (client.turn === turn && turn.listening && text) send({ type: 'stt_partial', text });
            },
          });
        }
      } catch (err) {
        turn.streamFailure = streamFailure(null, err);
        logger?.warn?.('[mobile-voice] ASR start failed');
      }
      send({ type: 'state', state: 'listening' });
    }

    conn.on('binary', (chunk) => {
      const turn = client.turn;
      if (!turn?.listening) return error('not_listening');
      if (!chunk.length || chunk.length % 2) return fail(turn, 'invalid_pcm');
      if (turn.bytes + chunk.length > MAX_BYTES) return fail(turn, 'audio_limit');
      const input = turn.pcm.subarray(turn.bytes, turn.bytes + chunk.length);
      chunk.copy(input);
      turn.bytes += chunk.length;
      try {
        turn.asr?.pushChunk(input);
      } catch (err) {
        turn.streamFailure = streamFailure(turn.asr, err);
        turn.asr.abort();
        turn.asr = null;
        logger?.warn?.('[mobile-voice] ASR input failed');
      }
    });

    async function finish(turn) {
      const { signal } = turn.controller;
      turn.listening = false;
      clearTimeout(turn.timer);
      const started = performance.now();
      const transcript = await recognize(turn, speechProvider, audioFrontend);
      signal.throwIfAborted();
      const sttMs = Math.round(performance.now() - started);
      send({ type: 'stt_final', text: transcript });
      if (!transcript) {
        client.turn = null;
        return send({ type: 'turn_done', ok: true, empty: true });
      }
      const target = await resolveTargetSession();
      signal.throwIfAborted();
      if (!target.ok || !target.sessionId) return fail(turn, 'session_unavailable');
      const computeBinding = sessionRouter.getComputeBinding?.();
      const turnExec = resolveTurnExecutionOptions({ computeBinding, transcript, deepModel, unsafeAudio: turn.unsafeAudio });
      turn.sessionId = target.sessionId;
      const { turnId } = await hubClient.sendTurn(turn.sessionId, {
        rawUserUtterance: transcript, adaptiveEscalation: turnExec.adaptiveEscalation,
        prompt: buildVoiceTurnPrompt(transcript, {
          enabled: voicePromptHint, readonlyFrontDesk: true, ambientSilent: false, presetHint: turnExec.promptHint,
        }),
        executionMode: 'readonly',
        ...(turnExec.model ? { model: turnExec.model } : {}),
        ...(turnExec.reasoningEffort ? { reasoningEffort: turnExec.reasoningEffort } : {}),
        ...(computeBinding?.contextTier ? { contextTier: computeBinding.contextTier } : {}),
      });
      if (!turnId) return fail(turn, 'dispatch_failed');
      // A cancellation can race the POST. Never stop a session without its exact turn ID.
      if (signal.aborted) return stopVoiceTurn(turn.sessionId, turnId, 'voice_barge_in');
      turn.turnId = turnId;
      const speaker = createMobileSpeaker(turn, speechProvider, send, sendBinary, fail);
      const { reply } = await waitForVoiceTurnReply({
        hubClient, sessionId: turn.sessionId, turnId, signal, speaker, logger,
      });
      signal.throwIfAborted();
      if (reply?.status !== 'completed' || !reply.content) return fail(turn, 'reply_failed');
      const replyText = reply.content;
      await speaker.finish(replyText);
      signal.throwIfAborted();
      const latencyMs = Math.round(performance.now() - started);
      e2eTelemetry?.record({
        ok: true, vadMethod: 'mobile_ptt', executionMode: 'readonly', sttMs, totalMs: latencyMs,
        transcriptChars: transcript.length, replyChars: replyText.length,
      });
      client.turn = null;
      send({ type: 'turn_done', ok: true, turnId, transcript, replyText, latencyMs });
    }

    conn.on('text', (raw) => {
      if (raw.length > 4096) return error('invalid_message');
      let msg;
      try { msg = JSON.parse(raw); } catch { return error('invalid_json'); }
      if (msg?.type === 'hello') {
        if (client.turn) return error('turn_busy');
        const { audio_params: params = PCM, tts_format: format = 'pcm16' } = msg;
        if (params?.format !== PCM.format || params.sample_rate !== PCM.sample_rate || params.channels !== 1
          || !['pcm16', 'mp3'].includes(format)) return error('unsupported_format');
        client.format = format;
        return send({ type: 'hello', protocol: 1, session_id: conn.id, audio_params: PCM, tts: PCM });
      }
      if (!client.format) return error('hello_required');
      if (msg?.type === 'abort') {
        cancel();
        return send({ type: 'state', state: 'idle' });
      }
      if (msg?.type !== 'listen') return error('invalid_message');
      if (msg.state === 'start' && msg.mode === 'manual') return begin();
      if (msg.state !== 'stop') return error('invalid_listen');
      const turn = client.turn;
      if (!turn?.listening) return error('not_listening');
      void finish(turn).catch(() => fail(turn, 'voice_turn_failed'));
    });
  }

  function hasActiveTurn() {
    for (const client of mobileClients.values()) if (client.turn) return true;
    return false;
  }
  function closeAll(reason = 'Server shutting down') {
    for (const [conn, client] of mobileClients) {
      client.cancel();
      conn.close(1001, reason);
    }
    mobileClients.clear();
  }
  return { handleWsConnection, hasActiveTurn, closeAll };
}
