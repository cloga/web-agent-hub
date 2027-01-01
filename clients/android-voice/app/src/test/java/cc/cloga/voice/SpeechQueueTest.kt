package cc.cloga.voice

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream

class SpeechQueueTest {
    private val pcm = SpeechFormat("pcm16", 16000, 1)
    private val mp3 = SpeechFormat("mp3", 24000, 1)

    @Test fun slowConsumerPreservesBurstAcrossSentences() = runBlocking {
        val queue = SpeechQueue()
        val encoded = ByteArray(4 * 1024 * 1024) { it.toByte() }
        val producer = async(start = CoroutineStart.UNDISPATCHED) {
            assertTrue(queue.start(pcm))
            repeat(1500) { index ->
                assertTrue("Rejected PCM frame $index", queue.write(ByteArray(1920) { index.toByte() }))
            }
            assertTrue(queue.end())
            assertTrue(queue.start(mp3))
            assertTrue(queue.write(encoded))
            assertTrue(queue.end())
        }
        withTimeout(5000) {
            assertEquals(pcm, queue.nextFormat())
            repeat(1500) { index ->
                assertArrayEquals(ByteArray(1920) { index.toByte() }, queue.nextBytes())
            }
            assertNull(queue.nextBytes())
            assertEquals(mp3, queue.nextFormat())
            val output = ByteArrayOutputStream()
            while (true) output.write(queue.nextBytes() ?: break)
            assertArrayEquals(encoded, output.toByteArray())
            producer.await()
        }
    }

    @Test fun mp3LimitAppliesToTheWholeSentenceAndResetsAtTheNextStart() = runBlocking {
        val queue = SpeechQueue()
        val producer = async {
            queue.start(mp3)
            repeat(4) { assertTrue(queue.write(ByteArray(1024 * 1024))) }
            assertFalse(queue.write(byteArrayOf(1)))
            queue.end()
            queue.start(mp3)
            assertTrue(queue.write(byteArrayOf(2)))
            queue.end()
        }
        withTimeout(5000) {
            assertEquals(mp3, queue.nextFormat())
            var length = 0
            while (true) length += queue.nextBytes()?.size ?: break
            assertEquals(4 * 1024 * 1024, length)
            assertEquals(mp3, queue.nextFormat())
            assertArrayEquals(byteArrayOf(2), queue.nextBytes())
            assertNull(queue.nextBytes())
            assertTrue(producer.await())
        }
    }

    @Test fun abortReleasesBackpressuredWriter() = runBlocking {
        val queue = SpeechQueue()
        val producer = async(start = CoroutineStart.UNDISPATCHED) {
            queue.start(pcm)
            val block = ByteArray(32768)
            repeat(1024) { if (!queue.write(block)) return@async false }
            true
        }
        assertFalse("A slow consumer must suspend, not drop data", producer.isCompleted)
        queue.stop()
        withTimeout(1000) { assertFalse(producer.await()) }
    }
}
