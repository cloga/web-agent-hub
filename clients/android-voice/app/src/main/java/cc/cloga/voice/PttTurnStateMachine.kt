package cc.cloga.voice

import cc.cloga.voice.TurnState.*

enum class TurnState { DISCONNECTED, IDLE, RECORDING, THINKING, SPEAKING }

class PttTurnStateMachine {
    var state = DISCONNECTED
        private set
    private var pressedAt = 0L
    private var streaming = false
    private var pendingSpeech = 0
    private var serverDone = false

    fun connected() {
        if (state == DISCONNECTED) state = IDLE
    }

    fun disconnected() {
        cancel()
        state = DISCONNECTED
    }

    fun press(now: Long): Boolean {
        if (state != IDLE) return false
        state = RECORDING
        pressedAt = now
        return true
    }

    fun canStream(now: Long): Boolean {
        if (state != RECORDING || now - pressedAt < 250) return false
        streaming = true
        return true
    }

    fun release(): Boolean {
        if (state != RECORDING) return false
        state = if (streaming) THINKING else IDLE
        return streaming
    }

    fun speechStarted(): Boolean {
        if (serverDone || (state != THINKING && state != SPEAKING)) return false
        pendingSpeech++
        state = SPEAKING
        return true
    }

    fun speechDrained() {
        if (pendingSpeech == 0) return
        if (--pendingSpeech == 0) {
            if (serverDone) cancel() else state = THINKING
        }
    }

    fun done() {
        if (state != SPEAKING && state != THINKING) return
        serverDone = true
        if (pendingSpeech == 0) cancel()
    }

    fun cancel(): Boolean {
        val sendAbort = streaming && !serverDone
        streaming = false
        pendingSpeech = 0
        serverDone = false
        if (state != DISCONNECTED) state = IDLE
        return sendAbort
    }
}
