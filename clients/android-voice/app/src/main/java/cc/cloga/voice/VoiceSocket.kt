package cc.cloga.voice

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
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
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class VoiceSocket(
    private val scope: CoroutineScope,
    private val event: (VoiceEvent) -> Unit,
    private val audio: (ByteArray) -> Unit,
    private val failed: (String) -> Unit
) : WebSocketListener() {
    companion object {
        private val client = OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .proxy(Proxy.NO_PROXY)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    }

    private val pending = AtomicInteger()
    private var socket: WebSocket? = null
    private var ready = false
    private var timeout: Job? = null

    fun open(request: Request) {
        close()
        socket = client.newWebSocket(request, this)
        timeout = scope.launch {
            delay(10000)
            fail("Gateway hello timed out")
        }
    }

    fun close() {
        timeout?.cancel()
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

    private fun dispatch(ws: WebSocket, action: () -> Unit) {
        if (pending.incrementAndGet() > 256) {
            pending.decrementAndGet()
            ws.cancel()
            return
        }
        scope.launch {
            pending.decrementAndGet()
            if (socket === ws) action()
        }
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
        if (!ready || bytes.size > 65536) fail("Invalid audio frame") else audio(bytes.toByteArray())
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        scope.launch { if (socket === webSocket) fail("Gateway closed the connection") }
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        scope.launch {
            if (socket === webSocket) {
                fail(if (response?.code in listOf(401, 403)) "Authorization failed" else "Connection failed")
            }
        }
    }
}
