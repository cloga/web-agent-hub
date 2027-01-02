package cc.cloga.camera

import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SdpBuilder {
    private val ready = CountDownLatch(1)
    @Volatile private var sps: ByteArray? = null
    @Volatile private var pps: ByteArray? = null

    fun update(nals: List<ByteArray>) {
        for (nal in nals) when (nal.nalType()) {
            7 -> if (nal.size >= 4) sps = nal
            8 -> if (nal.size >= 2) pps = nal
        }
        if (sps != null && pps != null) ready.countDown()
    }

    fun describe(ip: String, fps: Int): String? {
        if (!ready.await(1500, TimeUnit.MILLISECONDS)) return null
        val sequence = checkNotNull(sps)
        val profile = sequence.slice(1..3).joinToString("") { "%02x".format(it) }
        val sets = listOf(sequence, checkNotNull(pps)).joinToString(",") { Base64.getEncoder().encodeToString(it) }
        return listOf(
            "v=0", "o=- 1 1 IN IP4 $ip", "s=Hub Camera", "c=IN IP4 $ip", "t=0 0", "a=control:*",
            "m=video 0 RTP/AVP 96", "a=rtpmap:96 H264/90000", "a=framerate:$fps",
            "a=fmtp:96 packetization-mode=1;profile-level-id=$profile;sprop-parameter-sets=$sets",
            "a=control:trackID=0"
        ).joinToString("\r\n", postfix = "\r\n")
    }

    fun frame(nals: List<ByteArray>): List<ByteArray> {
        update(nals)
        val video = nals.filterNot { it.nalType() == 7 || it.nalType() == 8 }
        if (video.none { it.nalType() == 5 }) return video
        return listOf(sps ?: return emptyList(), pps ?: return emptyList()) + video
    }
}
