package cc.cloga.camera

import java.nio.ByteBuffer
import org.junit.Assert.*
import org.junit.Test

class PacketTest {
    @Test fun credentialsAreRandomAndAbsentFromDefaultDisplayAndInstaller() {
        val settings = Settings()
        val ip = "127.0.0.1"
        assertNotEquals(Settings().secret, settings.secret)
        assertTrue(settings.secret.matches(Regex("[a-zA-Z0-9_-]{16}")))
        assertFalse(settings.url(ip, false).contains(settings.secret))
        assertFalse(settings.installer(ip).contains(settings.secret))
        assertTrue(settings.url(ip, true).startsWith("rtsp://cam:${settings.secret}@"))
        assertFalse(Settings(auth = false).url(ip, true).contains('@'))
        assertThrows(IllegalArgumentException::class.java) { Settings(port = 1023) }
        assertThrows(IllegalArgumentException::class.java) { Settings(kbps = 4001) }
    }

    @Test fun privateRangesAndLoopbackOnly() {
        for (ip in listOf("10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.0.1", "127.0.0.1"))
            assertTrue(ip, NetworkPolicy.allowed(ip))
        for (ip in listOf("0.0.0.0", "127.0.0.2", "172.15.1.1", "172.32.0.1", "100.64.0.1",
            "8.8.8.8", "10.0.0.300", "::", "localhost", "10.1", "010.0.0.1"))
            assertFalse(ip, NetworkPolicy.allowed(ip))
    }

    @Test fun annexBAndFuAReassembleWithOneMarkerAndOneTimestamp() {
        val idr = byteArrayOf(0x65) + ByteArray(4200) { (it % 120 + 1).toByte() }
        val nals = annexB(byteArrayOf(0, 0, 0, 1, 0x67, 42, 0, 0, 1) + idr)
        assertEquals(2, nals.size)
        val rtp = H264RtpPacketizer()
        val seq = rtp.sequence
        val packets = mutableListOf<ByteArray>()
        rtp.packetize(nals, 1_000_000, packets::add)
        assertEquals(5, packets.size)
        val first = ByteBuffer.wrap(packets[0]).getInt(4)
        packets.forEachIndexed { i, packet ->
            assertTrue(packet.size <= 1400)
            assertEquals((seq + i) and 65535, ByteBuffer.wrap(packet).getShort(2).toInt() and 65535)
            assertEquals(first, ByteBuffer.wrap(packet).getInt(4))
            assertEquals(i == packets.lastIndex, packet[1] < 0)
            if (i > 0) assertEquals(0x7c, packet[12].toInt())
        }
        assertEquals(0x85, packets[1][13].toInt() and 255)
        assertEquals(0x45, packets.last()[13].toInt())
        assertArrayEquals(idr, packets.drop(1).fold(byteArrayOf(0x65)) { bytes, p -> bytes + p.drop(14) })
        for ((pts, delta) in listOf(1_100_000L to 9000, 1_090_000L to 9001))
            rtp.packetize(nals.take(1), pts) { assertEquals(first + delta, ByteBuffer.wrap(it).getInt(4)) }
    }
}
