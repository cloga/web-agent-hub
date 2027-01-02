package cc.cloga.camera

import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test

class FfmpegTest {
    @Test fun decodeLoopbackWithRealFfmpeg() {
        val ffmpeg = System.getenv("CAMERA_TEST_FFMPEG")
        assumeNotNull(ffmpeg)
        fun run(vararg args: String): ByteArray {
            val process = ProcessBuilder(ffmpeg, "-v", "error", *args).redirectError(ProcessBuilder.Redirect.INHERIT).start()
            try {
                assertTrue("ffmpeg timed out", process.waitFor(8, TimeUnit.SECONDS))
                assertEquals(0, process.exitValue())
                return process.inputStream.readBytes()
            } finally {
                process.destroyForcibly()
            }
        }
        val frame = annexB(run("-f", "lavfi", "-i", "color=c=blue:s=160x90:r=15", "-frames:v", "1",
            "-c:v", "libx264", "-profile:v", "baseline", "-tune", "zerolatency", "-f", "h264", "pipe:1"))
        val timer = Executors.newSingleThreadScheduledExecutor()
        try {
            lateinit var server: RtspServer
            server = RtspServer("127.0.0.1", 0, "fixture", 15, { fail("listener failed") }) {
                server.publish(frame, System.nanoTime() / 1000)
            }
            server.use {
                timer.scheduleAtFixedRate({ server.publish(frame, System.nanoTime() / 1000) }, 0, 67, TimeUnit.MILLISECONDS)
                for (mode in listOf("tcp", "udp")) {
                    val start = System.nanoTime()
                    val jpeg = run("-rtsp_transport", mode, "-probesize", "32", "-analyzeduration", "1", "-threads", "1",
                        "-i", "rtsp://cam:fixture@127.0.0.1:${it.localPort}${RtspServer.PATH}",
                        "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "2", "pipe:1")
                    val ms = (System.nanoTime() - start) / 1_000_000
                    println("$mode: ${jpeg.size} bytes, $ms ms")
                    assertTrue(jpeg.size > 100 && jpeg[0] == 0xff.toByte() && jpeg[1] == 0xd8.toByte())
                    if (mode == "tcp") assertTrue("First JPEG took $ms ms", ms < 500)
                }
            }
        } finally {
            timer.shutdownNow()
        }
    }
}
