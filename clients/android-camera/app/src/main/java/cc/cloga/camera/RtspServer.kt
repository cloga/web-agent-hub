package cc.cloga.camera

import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class RtspServer(
    private val ip: String,
    port: Int,
    password: String?,
    private val fps: Int,
    private val onFailure: () -> Unit,
    private val requestSyncFrame: () -> Unit
) : Closeable {
    companion object {
        const val MAX_CLIENTS = 4
        const val PATH = "/hub-camera/live"
    }

    private val auth = RtspAuth(password)
    private val sdp = SdpBuilder()
    private val clients = CopyOnWriteArraySet<Client>()
    private val listener = ServerSocket().apply {
        require(NetworkPolicy.allowed(ip))
        reuseAddress = true
        try {
            bind(InetSocketAddress(InetAddress.getByName(ip), port), MAX_CLIENTS)
        } catch (error: IOException) {
            close()
            throw error
        }
    }
    val localPort = listener.localPort
    private val base = "rtsp://$ip:$localPort$PATH/"
    val viewers get() = clients.count { it.playing }

    init {
        thread(name = "RTSP listener", isDaemon = true) {
            try {
                while (!listener.isClosed) {
                    val socket = listener.accept()
                    if (!NetworkPolicy.allowed(socket.inetAddress.hostAddress.orEmpty()) || clients.size >= MAX_CLIENTS) {
                        socket.close()
                        continue
                    }
                    val client = Client(socket)
                    clients.add(client)
                    if (listener.isClosed) client.close()
                    else thread(name = "RTSP control", isDaemon = true) { client.run() }
                }
            } catch (_: IOException) {
                if (!listener.isClosed) onFailure()
            }
        }
    }

    private class Frame(val nals: List<ByteArray>, val ptsUs: Long, val key: Boolean)

    fun publish(nals: List<ByteArray>, ptsUs: Long) {
        val video = sdp.frame(nals)
        if (video.isEmpty()) return
        val frame = Frame(video, ptsUs, video.any { it.nalType() == 5 })
        clients.forEach { it.offer(frame) }
    }

    override fun close() {
        listener.close()
        clients.forEach { it.close() }
    }

    private inner class Client(private val socket: Socket) : Closeable {
        private val frames = ArrayBlockingQueue<Frame>(4)
        private val session = UUID.randomUUID().toString()
        private val rtp = H264RtpPacketizer()
        @Volatile var playing = false
        @Volatile private var transport: Transport? = null
        private lateinit var output: DataOutputStream
        private var cseq = ""

        fun offer(frame: Frame) {
            if (playing && !frames.offer(frame)) close()
        }

        fun run() {
            try {
                socket.soTimeout = 10_000
                socket.tcpNoDelay = true
                socket.sendBufferSize = 128 * 1024
                val input = DataInputStream(socket.getInputStream().buffered())
                output = DataOutputStream(socket.getOutputStream().buffered())
                while (!socket.isClosed && handle(input.request())) Unit
            } catch (_: IOException) {
                // EOF, malformed input and socket timeouts end only this session.
            } finally {
                close()
            }
        }

        private fun handle(request: Request): Boolean {
            val (method, headers) = request
            cseq = headers.getValue("cseq")
            if (!auth.accepts(headers["authorization"])) {
                reply("401 Unauthorized", "WWW-Authenticate: Basic realm=\"HubCamera\"")
                return true
            }
            val id = headers["session"]?.substringBefore(';')
            if (method in listOf("PLAY", "TEARDOWN", "GET_PARAMETER") && (id != session || transport == null)) {
                reply("454 Session Not Found")
                return true
            }
            when (method) {
                "OPTIONS" -> reply(headers = "Public: OPTIONS, DESCRIBE, SETUP, PLAY, GET_PARAMETER, TEARDOWN")
                "DESCRIBE" -> {
                    val body = sdp.describe(ip, fps)
                    if (body == null) reply("503 Service Unavailable", "Retry-After: 1")
                    else reply(headers = "Content-Type: application/sdp\r\nContent-Base: $base", body = body)
                }
                "SETUP" -> {
                    if (transport != null) reply("455 Method Not Valid in This State")
                    else {
                        val selected = Transport.negotiate(headers["transport"].orEmpty(), socket)
                        if (selected == null) reply("461 Unsupported Transport")
                        else {
                            transport = selected
                            socket.soTimeout = 65_000
                            reply(headers = "Session: $session;timeout=60\r\nTransport: ${selected.header}")
                        }
                    }
                }
                "PLAY" -> {
                    if (playing) reply("455 Method Not Valid in This State")
                    else {
                        val info = "url=${base}trackID=0;seq=${rtp.sequence};rtptime=${rtp.initialTime}"
                        reply(headers = "Session: $session\r\nRange: npt=0.000-\r\nRTP-Info: $info")
                        playing = true
                        requestSyncFrame()
                        thread(name = "RTP sender", isDaemon = true) { sendFrames() }
                    }
                }
                "GET_PARAMETER" -> reply(headers = "Session: $session")
                "TEARDOWN" -> {
                    playing = false
                    reply(headers = "Session: $session")
                    return false
                }
                else -> reply("501 Not Implemented")
            }
            return true
        }

        private fun reply(status: String = "200 OK", headers: String = "", body: String = "") {
            val extra = if (headers.isEmpty()) "" else "$headers\r\n"
            synchronized(output) {
                output.writeBytes("RTSP/1.0 $status\r\nCSeq: $cseq\r\n${extra}Content-Length: ${body.length}\r\n\r\n$body")
                output.flush()
            }
        }

        private fun sendFrames() {
            var needsIdr = true
            try {
                val target = transport ?: return
                while (playing && !socket.isClosed) {
                    val frame = frames.poll(500, TimeUnit.MILLISECONDS) ?: continue
                    if (needsIdr && !frame.key) continue
                    needsIdr = false
                    rtp.packetize(frame.nals, frame.ptsUs) { target.send(it, output) }
                }
            } catch (_: IOException) {
                close()
            }
        }

        override fun close() {
            playing = false
            clients.remove(this)
            transport?.close()
            socket.close()
        }
    }
}
