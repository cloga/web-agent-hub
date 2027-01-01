package cc.cloga.voice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal class SpeechQueue {
    private sealed interface Packet {
        class Start(val format: SpeechFormat) : Packet
        class Bytes(val data: ByteArray) : Packet
        data object End : Packet
    }

    // A single ordered producer suspends when the device lags. Limit queued payload to 4 MiB.
    private val chunkSize = 4096
    private val queue = Channel<Packet>(VoiceWireProtocol.MAX_AUDIO_BYTES / chunkSize)
    private var mp3Remaining: Int? = null

    suspend fun start(format: SpeechFormat): Boolean {
        mp3Remaining = if (format.format == "mp3") VoiceWireProtocol.MAX_AUDIO_BYTES else null
        return send(Packet.Start(format))
    }

    suspend fun write(bytes: ByteArray): Boolean {
        mp3Remaining?.let {
            if (bytes.size > it) return false
            mp3Remaining = it - bytes.size
        }
        if (bytes.size <= chunkSize) return send(Packet.Bytes(bytes))
        for (offset in bytes.indices step chunkSize) {
            val chunk = bytes.copyOfRange(offset, minOf(offset + chunkSize, bytes.size))
            if (!send(Packet.Bytes(chunk))) return false
        }
        return true
    }

    suspend fun end() = send(Packet.End)

    private suspend fun send(packet: Packet): Boolean = try {
        queue.send(packet)
        true
    } catch (_: CancellationException) {
        // A local Stop cancels this queue, not the WebSocket handling subsequent turns.
        currentCoroutineContext().ensureActive()
        false
    }

    fun stop() = queue.cancel()

    suspend fun nextFormat(): SpeechFormat {
        val packet = queue.receive()
        check(packet is Packet.Start)
        return packet.format
    }

    suspend fun nextBytes(): ByteArray? = when (val packet = queue.receive()) {
        is Packet.Bytes -> packet.data
        Packet.End -> null
        is Packet.Start -> error("Missing speech end")
    }
}
