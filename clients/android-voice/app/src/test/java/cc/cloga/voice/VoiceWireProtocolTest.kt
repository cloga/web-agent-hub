package cc.cloga.voice

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class VoiceWireProtocolTest {
    private val wire = VoiceWireProtocol
    private val origin = "wss://voice.example.org"
    private val sample = "fixture"

    @Test fun exactControlMessages() {
        val hello = JSONObject(wire.hello)
        assertTrue(hello.similar(JSONObject("""
            {"type":"hello","clientId":"android-ptt",
             "audio_params":{"format":"pcm16","sample_rate":16000,"channels":1},"tts_format":"pcm16"}
        """)))
        assertTrue(JSONObject(wire.start).similar(JSONObject("""{"type":"listen","state":"start","mode":"manual"}""")))
        assertTrue(JSONObject(wire.stop).similar(JSONObject("""{"type":"listen","state":"stop"}""")))
        assertTrue(JSONObject(wire.abort).similar(JSONObject("""{"type":"abort"}""")))
    }

    @Test fun headerOnlyAndPrivateLan() {
        val request = wire.request("$origin/base/", sample)
        assertEquals("https://voice.example.org/base/mobile/ws", request.url.toString())
        assertEquals(listOf("Bearer $sample"), request.headers("Authorization"))
        assertFalse(request.url.toString().contains(sample))
        for (prefix in listOf(listOf(10, 1), listOf(172, 16), listOf(172, 31), listOf(192, 168))) {
            val host = (prefix + listOf(0, 2)).joinToString(".")
            assertEquals("http://$host:8080/mobile/ws", wire.request("ws://$host:8080", sample).url.toString())
        }
    }

    @Test fun rejectPublicCleartextAndAmbiguousOrSensitiveInputs() {
        for (base in listOf(
            "https://voice.example.org", "ws://voice.example.org", "ws://203.0.113.1",
            "ws://172.32.0.2", "ws://0${listOf(10, 0, 0, 2).joinToString(".")}", "wss://user@voice.example.org", "$origin#frag",
            "$origin?token=x", "$origin?%74oken=x", "$origin?a=b&TOKEN=x", "$origin:99999",
            "$origin\\@elsewhere", "wss://", "$origin/../other"
        )) assertThrows(IllegalArgumentException::class.java) { wire.request(base, sample) }
        for (value in listOf("", "  ", "two words", "x\r\nInjected:y", "x\u0000")) {
            assertThrows(IllegalArgumentException::class.java) { wire.request(origin, value) }
        }
    }

    @Test fun decodeControlAndTranscriptEvents() {
        for (name in listOf("hello", "tts_end", "turn_done", "error")) {
            assertEquals(name, wire.decode("""{"type":"$name"}""").type)
        }
        for (name in listOf("stt_partial", "stt_final", "reply_delta")) {
            assertEquals("abc", wire.decode("""{"type":"$name","text":"abc"}""").text)
        }
        assertEquals("abc", wire.decode("""{"type":"reply_delta","delta":"abc"}""").text)
        assertEquals("idle", wire.decode("""{"type":"state","state":"idle"}""").text)
    }

    @Test fun validateAudioBeforeAllocatingPlayback() {
        for (format in listOf("pcm16", "mp3")) {
            val event = wire.decode("""{"type":"tts_start","format":"$format","sample_rate":24000,"channels":1,"sentence":"abc"}""")
            assertEquals(SpeechFormat(format, 24000, 1), event.audio)
            assertEquals("abc", event.text)
        }
        for (body in listOf(
            "{", "{}", """{"type":"unknown"}""", """{"type":"tts_start","format":"pcm16"}""",
            """{"type":"tts_start","format":"opus","sample_rate":16000,"channels":1}""",
            """{"type":"tts_start","format":"pcm16","sample_rate":0,"channels":3}"""
        )) assertThrows(IllegalArgumentException::class.java) { wire.decode(body) }
    }

    @Test fun stalledUiSurvivesLanBurstInOrder() = exerciseBurst(700, 1920)

    @Test fun largeBinaryMessageFitsMp3Budget() = exerciseBurst(1, 4 * 1024 * 1024)

    @Test fun oversizedBinaryIsRejectedBeforeDelivery() = exerciseBurst(1, 4 * 1024 * 1024 + 1, reject = true)

    private fun exerciseBurst(count: Int, size: Int, reject: Boolean = false) = runBlocking {
        val sent = CountDownLatch(1)
        val received = Channel<Any>(count + 8)
        val peer = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                webSocket.send("""{"type":"hello"}""")
                repeat(count) { i -> webSocket.send(ByteArray(size) { i.toByte() }.toByteString()) }
                webSocket.send("""{"type":"turn_done"}""")
                sent.countDown()
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }
        }
        val session = VoiceSocket(this, {
            if (it.type == "hello") assertTrue(sent.await(5, TimeUnit.SECONDS))
            received.trySend(it.type)
        }, { received.trySend(it) }, { received.trySend(it) })
        MockWebServer().use { server ->
            server.enqueue(MockResponse().withWebSocketUpgrade(peer))
            server.start()
            session.open(wire.request(origin, sample).newBuilder().url(server.url("/mobile/ws")).build())
            try {
                withTimeout(10000) {
                    assertEquals("hello", received.receive())
                    if (reject) {
                        assertEquals("Invalid audio frame", received.receive())
                        return@withTimeout
                    }
                    repeat(count) { i ->
                        val data = received.receive()
                        assertTrue("Audio interrupted at $i: $data", data is ByteArray)
                        assertArrayEquals(ByteArray(size) { i.toByte() }, data as ByteArray)
                    }
                    assertEquals("turn_done", received.receive())
                }
            } finally {
                session.close()
            }
        }
    }

    @Test fun webSocketHandshakeAndOrderedBinaryFrames() = runBlocking {
        val incoming = Channel<Any>(16)
        val received = Channel<Any>(16)
        val pcm = ByteArray(1920) { it.toByte() }
        val peer = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                incoming.trySend(text)
                when (text) {
                    wire.hello -> webSocket.send("""{"type":"hello"}""")
                    wire.stop -> {
                        webSocket.send("""{"type":"tts_start","format":"pcm16","sample_rate":16000,"channels":1}""")
                        webSocket.send(pcm.toByteString())
                        webSocket.send("""{"type":"tts_end"}""")
                        webSocket.send("""{"type":"turn_done"}""")
                    }
                }
            }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                incoming.trySend(bytes)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }
        }
        val session = VoiceSocket(this, { received.trySend(it.type) },
            { received.trySend(it.toByteString()) }, { received.trySend(it) })
        MockWebServer().use { server ->
            server.enqueue(MockResponse().withWebSocketUpgrade(peer))
            server.start()
            val request = wire.request(origin, sample)
            session.open(request.newBuilder().url(server.url(request.url.encodedPath)).build())
            try {
                withTimeout(5000) {
                    assertEquals("hello", received.receive())
                    val upgrade = requireNotNull(server.takeRequest(1, TimeUnit.SECONDS))
                    assertEquals("/mobile/ws", upgrade.path)
                    assertEquals("Bearer $sample", upgrade.getHeader("Authorization"))
                    assertEquals(wire.hello, incoming.receive())
                    session.send(wire.start)
                    session.send(pcm)
                    session.send(wire.stop)
                    assertEquals(wire.start, incoming.receive())
                    assertEquals(pcm.toByteString(), incoming.receive())
                    assertEquals(wire.stop, incoming.receive())
                    assertEquals("tts_start", received.receive())
                    assertEquals(pcm.toByteString(), received.receive())
                    assertEquals("tts_end", received.receive())
                    assertEquals("turn_done", received.receive())
                }
            } finally {
                session.close()
            }
        }
    }
}
