package cc.cloga.voice

import android.content.Context
import android.os.SystemClock
import cc.cloga.voice.TurnState.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

class VoiceSession(context: Context, private val scope: CoroutineScope, private val render: () -> Unit) {
    private val turn = PttTurnStateMachine()
    private val routes = AudioRouteController(context)
    private val socket = VoiceSocket(scope, ::event, ::downlink, ::disconnect)
    private var recording: Job? = null
    private var deadline: Job? = null
    private var lastActivity = 0L
    private var waitingForPlayer = false
    private var player: PcmAudioPlayer? = null
    private var receiving = false
    private var retainHeadset = false
    private var preRoll: MutableList<ByteArray>? = null
    private var microphone = ""
    private var partial = ""
    private var answer = ""
    private var sentence = ""
    var notice = ""
        private set

    val state get() = turn.state
    val route get() = microphone.ifEmpty { routes.output() }
    val transcript get() = partial
    val reply get() = answer.ifEmpty { sentence }

    fun connect(config: VoiceConfig) {
        disconnect("Connecting…")
        try {
            socket.open(VoiceWireProtocol.request(config.gateway, config.token))
        } catch (_: IllegalArgumentException) {
            disconnect("Check gateway and token")
        }
    }

    fun disconnect(reason: String = "") {
        socket.close()
        reset()
        turn.disconnected()
        notice = reason
        render()
    }

    private fun reset() {
        recording?.cancel()
        recording = null
        preRoll = null
        deadline?.cancel()
        val previous = player
        player = null
        previous?.stop()
        waitingForPlayer = false
        receiving = false
        routes.clear()
        microphone = ""
    }

    fun cancel(reason: String = "") {
        val abort = turn.cancel()
        reset()
        if (abort && !socket.send(VoiceWireProtocol.abort)) return
        notice = reason
        render()
    }

    fun press(config: VoiceConfig) {
        if (recording != null || !turn.press(SystemClock.elapsedRealtime())) return
        notice = ""
        microphone = "Selecting mic…"
        retainHeadset = config.hfp
        preRoll = mutableListOf()
        render()
        recording = scope.launch(start = CoroutineStart.LAZY) {
            try {
                routes.capture(config.bluetooth, { microphone = it; render() }, ::frame)
            } catch (_: IllegalStateException) {
                ensureActive()
                cancel("Microphone unavailable")
            } catch (_: IllegalArgumentException) {
                cancel("Unsupported microphone format")
            } catch (_: SecurityException) {
                cancel("Microphone permission required")
            }
        }
        recording?.start()
    }

    private fun frame(bytes: ByteArray) {
        val pending = preRoll
        if (pending == null) {
            socket.send(bytes)
        } else {
            pending.add(bytes)
            if (pending.size > 8) cancel("Unexpected microphone timing") else beginIfReady()
        }
    }

    private fun beginIfReady() {
        val pending = preRoll ?: return
        if (pending.isEmpty() || !turn.canStream(SystemClock.elapsedRealtime())) return
        preRoll = null
        partial = ""
        answer = ""
        sentence = ""
        render()
        if (!socket.send(VoiceWireProtocol.start)) return
        for (bytes in pending) if (!socket.send(bytes)) return
    }

    fun release() {
        val job = recording ?: return
        if (!job.isActive) return
        job.cancel()
        beginIfReady()
        val sendStop = turn.release()
        preRoll = null
        scope.launch {
            // AudioRecord must be closed and media routing restored before the gateway can reply.
            job.join()
            if (recording !== job) return@launch
            recording = null
            microphone = ""
            if (!sendStop || !retainHeadset) routes.clear()
            if (sendStop) {
                if (!socket.send(VoiceWireProtocol.stop)) return@launch
                lastActivity = SystemClock.elapsedRealtime()
                deadline = scope.launch {
                    while (true) {
                        if (waitingForPlayer) lastActivity = SystemClock.elapsedRealtime()
                        val remaining = 120000 - (SystemClock.elapsedRealtime() - lastActivity)
                        if (remaining <= 0) {
                            cancel("Turn timed out")
                            break
                        }
                        delay(remaining)
                    }
                }
            } else {
                notice = "Hold longer and wait for the mic"
            }
            render()
        }
    }

    private suspend fun event(message: VoiceEvent) {
        lastActivity = SystemClock.elapsedRealtime()
        when (message.type) {
            "hello" -> { turn.connected(); notice = "" }
            "state" -> if (state == THINKING) notice = message.text.take(60)
            "error" -> return cancel("Gateway error")
            "stt_partial", "stt_final" -> if (state != IDLE) partial = message.text.take(16384)
            "reply_delta" -> if (state == THINKING || state == SPEAKING) {
                answer = (answer + message.text).takeLast(32768)
            }
            "tts_start" -> {
                if (receiving) return cancel("Overlapping audio")
                if (!turn.speechStarted()) return
                notice = ""
                sentence = message.text
                receiving = true
                if (player == null) {
                    player = PcmAudioPlayer(scope, routes.headset, {
                        turn.speechDrained()
                        finishIfIdle()
                        render()
                    }, { cancel("Playback failed") })
                }
                enqueue { start(requireNotNull(message.audio)) }
            }
            "tts_end" -> {
                if (!receiving) return
                receiving = false
                enqueue { end() }
            }
            "turn_done" -> {
                if (receiving) return cancel("Missing audio end")
                deadline?.cancel()
                turn.done()
                finishIfIdle()
            }
        }
        render()
    }

    private suspend fun downlink(bytes: ByteArray) {
        if (receiving) enqueue { write(bytes) }
    }

    private suspend fun enqueue(send: suspend PcmAudioPlayer.() -> Boolean) {
        val active = player ?: return
        waitingForPlayer = true
        val accepted = active.send()
        if (player !== active) return
        waitingForPlayer = false
        lastActivity = SystemClock.elapsedRealtime()
        if (!accepted) cancel("MP3 sentence too large")
    }

    private fun finishIfIdle() {
        if (state == IDLE) {
            reset()
            notice = ""
        }
    }
}
