package cc.cloga.voice

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.net.Proxy

class VoiceSocket(
    private val scope: CoroutineScope,
    private val event: suspend (VoiceEvent) -> Unit,
    private val audio: suspend (ByteArray) -> Unit,
    private val failed: (String) -> Unit
) {
    companion object {
        private val client = OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .proxy(Proxy.NO_PROXY)
            // A busy reader cannot process pong frames. Use handshake and turn inactivity deadlines.
            .build()
    }

    private var inbound: Inbound? = null
    private var socket: WebSocket? = null
    private var ready = false
    private var timeout: Job? = null

    fun open(request: Request) {
        close()
        val listener = Inbound()
        inbound = listener
        socket = client.newWebSocket(request, listener)
        timeout = scope.launch {
            delay(10000)
            fail("Gateway hello timed out")
        }
    }

    fun close() {
        timeout?.cancel()
        inbound?.stop()
        inbound = null
        val old = socket
        socket = null
        if (ready) old?.close(1000, null) else old?.cancel()
        ready = false
    }

    private fun fail(reason: String) {
        close()
        failed(reason)
    }

    fun send(message: String): Boolean {
        if (socket?.send(message) == true) return true
        fail("Gateway disconnected")
        return false
    }

    fun send(frame: ByteArray): Boolean {
        val current = socket
        if (current != null && current.queueSize() < 128 * 1024 && current.send(frame.toByteString())) return true
        fail("Audio upload stalled")
        return false
    }

    private inner class Inbound : WebSocketListener() {
        private val messages = Channel<suspend () -> Unit>(1)
        private val consumer = scope.launch {
            for (handle in messages) handle()
        }.apply { invokeOnCompletion { messages.cancel() } }

        fun stop() {
            messages.cancel()
            consumer.cancel()
        }

        // OkHttp calls these callbacks serially on its reader thread. Only that thread
        // waits for space; the foreground consumer can suspend or be cancelled at any time.
        private fun dispatch(ws: WebSocket, action: suspend () -> Unit) {
            if (messages.trySendBlocking(action).isFailure) ws.cancel()
        }

        override fun onOpen(webSocket: WebSocket, response: Response) =
            dispatch(webSocket) { send(VoiceWireProtocol.hello) }

        override fun onMessage(webSocket: WebSocket, text: String) = dispatch(webSocket) {
            val message = try {
                VoiceWireProtocol.decode(text)
            } catch (_: IllegalArgumentException) {
                fail("Invalid gateway event")
                return@dispatch
            }
            if (message.type == "hello") {
                timeout?.cancel()
                ready = true
            }
            if (ready) event(message) else fail("Gateway rejected the handshake")
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = dispatch(webSocket) {
            if (!ready || bytes.size > VoiceWireProtocol.MAX_AUDIO_BYTES) fail("Invalid audio frame")
            else audio(bytes.toByteArray())
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            dispatch(webSocket) { fail("Gateway closed the connection") }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            scope.launch {
                if (socket === webSocket) {
                    fail(if (response?.code in listOf(401, 403)) "Authorization failed" else "Connection failed")
                }
            }
        }
    }
}
