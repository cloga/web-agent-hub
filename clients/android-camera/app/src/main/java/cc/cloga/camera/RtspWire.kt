package cc.cloga.camera

import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Socket
import java.net.SocketException
import java.security.MessageDigest
import java.util.Base64

class RtspAuth(password: String?) {
    private fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
    private val expected = password?.let { digest(Base64.getEncoder().encodeToString("cam:$it".toByteArray())) }

    fun accepts(header: String?): Boolean = expected == null ||
        (header != null && header.startsWith("Basic ", true) &&
            MessageDigest.isEqual(expected, digest(header.substring(6))))
}

data class Request(val method: String, val headers: Map<String, String>)

fun DataInputStream.request(): Request {
    // RTCP receiver reports can arrive on the same connection between requests.
    var first = readUnsignedByte()
    while (first == 36) {
        readUnsignedByte()
        readFully(ByteArray(readUnsignedShort()))
        first = readUnsignedByte()
    }
    val text = StringBuilder().append(first.toChar())
    while (!text.endsWith("\r\n\r\n")) {
        if (text.length >= 8192) throw IOException("RTSP header too large")
        text.append(readUnsignedByte().toChar())
    }
    val lines = text.toString().trimEnd().split("\r\n")
    val fields = lines.drop(1).associate {
        it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim()
    }
    if (fields["cseq"]?.toUIntOrNull() == null) throw IOException("Invalid CSeq")
    val size = fields.getOrDefault("content-length", "0").toIntOrNull()
    if (size == null || size !in 0..8192) throw IOException("Invalid body length")
    if (size > 0) readFully(ByteArray(size))
    return Request(lines.first().substringBefore(' '), fields)
}

class Transport private constructor(
    val header: String,
    private val channel: Int,
    private val rtp: DatagramSocket? = null,
    private val rtcp: DatagramSocket? = null
) : Closeable {
    fun send(packet: ByteArray, output: DataOutputStream) {
        if (rtp != null) {
            rtp.send(DatagramPacket(packet, packet.size))
        } else synchronized(output) {
            output.writeByte(36)
            output.writeByte(channel)
            output.writeShort(packet.size)
            output.write(packet)
            output.flush()
        }
    }

    override fun close() {
        rtp?.close()
        rtcp?.close()
    }

    companion object {
        fun negotiate(value: String, socket: Socket): Transport? {
            val parts = value.lowercase().split(';').map { it.trim() }
            if ("multicast" in parts || parts.any { it.startsWith("destination=") }) return null
            val tcp = parts.first() == "rtp/avp/tcp"
            if (!tcp && parts.first() !in listOf("rtp/avp", "rtp/avp/udp")) return null
            val key = if (tcp) "interleaved=" else "client_port="
            val pair = parts.firstOrNull { it.startsWith(key) }?.removePrefix(key) ?: return null
            val port = pair.substringBefore('-').toIntOrNull() ?: return null
            if (port !in (if (tcp) 0..254 else 1..65534) || pair != "$port-${port + 1}") return null
            if (tcp) return Transport("RTP/AVP/TCP;unicast;interleaved=$pair", port)

            repeat(16) {
                val data = DatagramSocket(0, socket.localAddress)
                if (data.localPort % 2 == 1) {
                    data.close()
                    return@repeat
                }
                val control = try {
                    DatagramSocket(data.localPort + 1, socket.localAddress)
                } catch (_: SocketException) {
                    data.close()
                    return@repeat
                }
                try {
                    data.connect(socket.inetAddress, port)
                } catch (error: IOException) {
                    data.close()
                    control.close()
                    throw error
                }
                val ports = "${data.localPort}-${control.localPort}"
                return Transport("RTP/AVP;unicast;client_port=$pair;server_port=$ports", 0, data, control)
            }
            return null
        }
    }
}
