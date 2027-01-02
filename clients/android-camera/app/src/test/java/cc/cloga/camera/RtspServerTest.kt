package cc.cloga.camera

import java.io.DataInputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.Socket
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.*
import org.junit.Test

class RtspServerTest {
    private val host = "127.0.0.1"
    private val sps = byteArrayOf(0x67, 0x42, 0, 0x1f)
    private val pps = byteArrayOf(0x68, 0x21)
    private val idr = byteArrayOf(0x65, 0x33)
    private val requests = AtomicInteger()

    private fun server(password: String? = null): RtspServer {
        lateinit var server: RtspServer
        server = RtspServer(host, 0, password, 15, { fail("listener failed") }) {
            requests.incrementAndGet()
            server.publish(listOf(byteArrayOf(0x41, 1)), 0)
            server.publish(listOf(idr), 100)
        }
        return server
    }

    private inner class Client(server: RtspServer) : Socket(host, server.localPort) {
        private val input = DataInputStream(getInputStream().buffered())
        private var seq = 0
        private var session = ""
        var password: String? = null
        init { soTimeout = 3500 }

        fun call(method: String, transport: String? = null, code: Int = 200): String {
            val lines = mutableListOf("$method rtsp://$host:$port/live RTSP/1.0", "CSeq: ${++seq}")
            if (session.isNotEmpty()) lines.add("Session: $session")
            password?.let { lines.add("Authorization: Basic " + Base64.getEncoder().encodeToString("cam:$it".toByteArray())) }
            transport?.let { lines.add("Transport: $it") }
            getOutputStream().write(lines.joinToString("\r\n", postfix = "\r\n\r\n").toByteArray())
            val response = StringBuilder()
            while (!response.endsWith("\r\n\r\n")) response.append(input.readUnsignedByte().toChar())
            assertTrue(response.toString(), response.startsWith("RTSP/1.0 $code "))
            assertTrue(response.contains("CSeq: $seq\r\n"))
            Regex("Session: ([^;\\r]+)").find(response)?.let { session = it.groupValues[1] }
            val length = Regex("Content-Length: (\\d+)").find(response)!!.groupValues[1].toInt()
            return response.append(String(ByteArray(length).also { input.readFully(it) })).toString()
        }

        fun packet(): ByteArray {
            assertEquals(36, input.readUnsignedByte())
            assertEquals(0, input.readUnsignedByte())
            return ByteArray(input.readUnsignedShort()).also { input.readFully(it) }
        }
    }

    @Test fun challengeSdpInterleavedSyncAndKeepalive() {
        server("sample").use { server ->
            server.publish(listOf(sps), 0)
            server.publish(listOf(pps), 0)
            Client(server).use { client ->
                assertTrue(client.call("OPTIONS", code = 401).contains("WWW-Authenticate: Basic realm=\"HubCamera\""))
                client.password = "wrong"
                client.call("DESCRIBE", code = 401)
                client.password = "sample"
                assertTrue(client.call("OPTIONS").contains("TEARDOWN"))
                val sdp = client.call("DESCRIBE")
                assertTrue(sdp.contains("profile-level-id=42001f;sprop-parameter-sets=Z0IAHw==,aCE="))
                client.call("PLAY", code = 454)
                client.call("SETUP", "RTP/AVP;multicast;client_port=1-2", 461)
                val transport = "RTP/AVP/TCP;unicast;interleaved=0-1"
                assertTrue(client.call("SETUP", transport).contains(transport))
                assertTrue(client.call("PLAY").contains("RTP-Info: url="))
                for (nal in listOf(sps, pps, idr)) {
                    val packet = client.packet()
                    assertEquals(nal === idr, packet[1] < 0)
                    assertArrayEquals(nal, packet.copyOfRange(12, packet.size))
                }
                assertEquals(1, requests.get())
                assertEquals(1, server.viewers)
                client.getOutputStream().write(byteArrayOf(36, 1, 0, 2, 1, 2))
                client.call("GET_PARAMETER")
                client.call("TEARDOWN")
                assertEquals(0, server.viewers)
            }
        }
    }

    @Test fun udpUnicastAndNotReadyTimeout() {
        server().use { server ->
            Client(server).use { client ->
                client.call("DESCRIBE", code = 503)
                server.publish(listOf(sps, pps), 0)
                DatagramSocket(0, InetAddress.getByName(host)).use { udp ->
                    udp.soTimeout = 2000
                    val p = udp.localPort
                    val setup = client.call("SETUP", "RTP/AVP;unicast;client_port=$p-${p + 1}")
                    client.call("PLAY")
                    for (nal in listOf(sps, pps, idr)) {
                        val packet = DatagramPacket(ByteArray(1400), 1400)
                        udp.receive(packet)
                        assertTrue(setup.contains("server_port=${packet.port}-"))
                        assertArrayEquals(nal, packet.data.copyOfRange(12, packet.length))
                    }
                    client.call("TEARDOWN")
                }
            }
        }
    }

    @Test fun maxConnectionsAndSlowReaderIsolation() {
        server().use { server ->
            val clients = List(4) { Client(server).apply { call("OPTIONS") } }
            Client(server).use { assertEquals(-1, it.getInputStream().read()) }
            clients.first().run {
                call("SETUP", "RTP/AVP/TCP;unicast;interleaved=0-1")
                call("PLAY")
            }
            val large = byteArrayOf(0x65) + ByteArray(256_000)
            repeat(32) { server.publish(listOf(sps, pps, large), it * 1000L) }
            assertEquals(0, server.viewers)
            clients.last().call("OPTIONS")
            clients.forEach { it.close() }
        }
    }
}
