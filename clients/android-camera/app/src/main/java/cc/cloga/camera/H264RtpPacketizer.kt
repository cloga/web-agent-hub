package cc.cloga.camera

import java.nio.ByteBuffer
import kotlin.random.Random

fun ByteArray.nalType() = first().toInt() and 31

fun annexB(bytes: ByteArray): List<ByteArray> {
    val result = mutableListOf<ByteArray>()
    var start = 0
    var zeros = 0
    for (i in bytes.indices) {
        val byte = bytes[i].toInt()
        if (byte == 1 && zeros >= 2) {
            if (start < i - zeros) result.add(bytes.copyOfRange(start, i - zeros))
            start = i + 1
        }
        zeros = if (byte == 0) zeros + 1 else 0
    }
    if (start < bytes.size - zeros) result.add(bytes.copyOfRange(start, bytes.size - zeros))
    return result
}

class H264RtpPacketizer {
    private val ssrc = Random.nextInt()
    val initialTime = Random.nextInt().toLong() and 0xffffffffL
    var sequence = Random.nextInt(65536)
        private set
    private var originUs: Long? = null
    private var ticks = -1L

    fun packetize(nals: List<ByteArray>, ptsUs: Long, send: (ByteArray) -> Unit) {
        val origin = originUs ?: ptsUs.also { originUs = it }
        ticks = maxOf(ticks + 1, (ptsUs - origin) * 90 / 1000)
        val timestamp = (initialTime + ticks).toInt()
        fun header(size: Int, marker: Boolean): ByteBuffer {
            val packet = ByteBuffer.allocate(12 + size)
            packet.put(0x80.toByte()).put((if (marker) 0xe0 else 96).toByte())
                .putShort(sequence.toShort()).putInt(timestamp).putInt(ssrc)
            sequence = (sequence + 1) and 65535
            return packet
        }
        nals.forEachIndexed { index, nal ->
            val last = index == nals.lastIndex
            if (nal.size <= 1388) {
                send(header(nal.size, last).put(nal).array())
            } else {
                val indicator = (nal[0].toInt() and 0xe0) or 28
                var offset = 1
                while (offset < nal.size) {
                    val count = minOf(1386, nal.size - offset)
                    val end = offset + count == nal.size
                    val flags = if (offset == 1) 0x80 else if (end) 0x40 else 0
                    send(header(2 + count, last && end).put(indicator.toByte())
                        .put((flags or nal.nalType()).toByte()).put(nal, offset, count).array())
                    offset += count
                }
            }
        }
    }
}
