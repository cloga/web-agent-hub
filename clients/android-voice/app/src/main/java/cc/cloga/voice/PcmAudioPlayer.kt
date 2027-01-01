package cc.cloga.voice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaDataSource
import android.media.MediaPlayer
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.IOException

class PcmAudioPlayer(
    scope: CoroutineScope,
    hfp: Boolean,
    private val drained: () -> Unit,
    private val failed: () -> Unit
) {
    private val queue = SpeechQueue()
    private val attributes = AudioAttributes.Builder()
        .setUsage(if (hfp) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    private val worker = scope.launch(Dispatchers.IO) {
        try {
            while (true) {
                val format = queue.nextFormat()
                if (format.format == "pcm16") playPcm(format) else playMp3()
                withContext(Dispatchers.Main.immediate) { drained() }
            }
        } catch (_: IOException) {
            withContext(Dispatchers.Main.immediate) { failed() }
        } catch (_: IllegalStateException) {
            currentCoroutineContext().ensureActive()
            withContext(Dispatchers.Main.immediate) { failed() }
        } catch (_: IllegalArgumentException) {
            withContext(Dispatchers.Main.immediate) { failed() }
        } catch (_: UnsupportedOperationException) {
            withContext(Dispatchers.Main.immediate) { failed() }
        }
    }

    suspend fun start(format: SpeechFormat) = queue.start(format)
    suspend fun write(bytes: ByteArray) = queue.write(bytes)
    suspend fun end() = queue.end()

    fun stop() {
        worker.cancel()
        queue.stop()
    }

    private suspend fun playPcm(format: SpeechFormat) {
        val mask = if (format.channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
        val frameBytes = format.channels * 2
        val min = AudioTrack.getMinBufferSize(format.sampleRate, mask, AudioFormat.ENCODING_PCM_16BIT)
        check(min > 0)
        val track = AudioTrack.Builder()
            .setAudioAttributes(attributes)
            .setAudioFormat(AudioFormat.Builder().setSampleRate(format.sampleRate)
                .setChannelMask(mask).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setTransferMode(AudioTrack.MODE_STREAM).setBufferSizeInBytes(min * 2).build()
        try {
            track.play()
            var frames = 0L
            var tail = ByteArray(0)
            while (true) {
                val chunk = queue.nextBytes() ?: break
                val block = if (tail.isEmpty()) chunk else tail + chunk
                val aligned = block.size - block.size % frameBytes
                track.writeBlock(block, aligned)
                frames += aligned / frameBytes
                tail = block.copyOfRange(aligned, block.size)
            }
            check(tail.isEmpty())
            // A short final sentence may never reach the platform start threshold.
            val padding = ByteArray(track.bufferSizeInFrames * frameBytes)
            track.writeBlock(padding, padding.size)
            check(withTimeoutOrNull(5000) {
                while (track.playbackHeadPosition.toLong() < frames) delay(10)
                true
            } == true)
        } finally {
            try {
                if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.pause()
                track.flush()
                track.stop()
            } finally {
                track.release()
            }
        }
    }

    private suspend fun AudioTrack.writeBlock(bytes: ByteArray, length: Int) {
        var offset = 0
        var lastProgress = System.nanoTime()
        while (offset < length) {
            currentCoroutineContext().ensureActive()
            val written = write(bytes, offset, length - offset, AudioTrack.WRITE_NON_BLOCKING)
            check(written >= 0)
            if (written == 0) {
                check(System.nanoTime() - lastProgress < 5_000_000_000L)
                delay(8)
            } else {
                offset += written
                lastProgress = System.nanoTime()
            }
        }
    }

    private suspend fun playMp3() {
        val buffer = ByteArrayOutputStream()
        while (true) {
            val bytes = queue.nextBytes() ?: break
            buffer.write(bytes)
        }
        val source = MemorySource(buffer.toByteArray())
        withContext(Dispatchers.Main.immediate) {
            val player = MediaPlayer()
            try {
                val prepared = CompletableDeferred<Boolean>()
                val complete = CompletableDeferred<Boolean>()
                player.setAudioAttributes(attributes)
                player.setDataSource(source)
                player.setOnPreparedListener { prepared.complete(true) }
                player.setOnErrorListener { _, _, _ ->
                    prepared.complete(false)
                    complete.complete(false)
                    true
                }
                player.setOnCompletionListener { complete.complete(true) }
                player.prepareAsync()
                check(withTimeoutOrNull(10000) { prepared.await() } == true)
                player.start()
                var previous = -1
                while (true) {
                    val result = withTimeoutOrNull(10000) { complete.await() }
                    if (result != null) {
                        check(result)
                        break
                    }
                    val position = player.currentPosition
                    check(position > previous)
                    previous = position
                }
            } finally {
                player.release()
            }
        }
    }

    private class MemorySource(private val bytes: ByteArray) : MediaDataSource() {
        override fun getSize() = bytes.size.toLong()
        override fun close() = Unit
        override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
            if (position < 0 || position >= bytes.size) return -1
            val length = minOf(size, bytes.size - position.toInt())
            bytes.copyInto(buffer, offset, position.toInt(), position.toInt() + length)
            return length
        }
    }
}
