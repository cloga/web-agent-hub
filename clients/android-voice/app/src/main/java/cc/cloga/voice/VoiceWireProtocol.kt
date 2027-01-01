package cc.cloga.voice

import okhttp3.Request
import org.json.JSONException
import org.json.JSONObject
import java.net.URI
import java.net.URISyntaxException

data class SpeechFormat(val format: String, val sampleRate: Int, val channels: Int)
data class VoiceEvent(val type: String, val text: String = "", val audio: SpeechFormat? = null)

object VoiceWireProtocol {
    const val MAX_AUDIO_BYTES = 4 * 1024 * 1024
    const val hello = """{"type":"hello","clientId":"android-ptt","audio_params":{"format":"pcm16","sample_rate":16000,"channels":1},"tts_format":"pcm16"}"""
    const val start = """{"type":"listen","state":"start","mode":"manual"}"""
    const val stop = """{"type":"listen","state":"stop"}"""
    const val abort = """{"type":"abort"}"""

    fun request(base: String, token: String): Request {
        val uri = try {
            URI(base)
        } catch (_: URISyntaxException) {
            throw IllegalArgumentException("Invalid gateway")
        }
        require(uri.scheme == "ws" || uri.scheme == "wss")
        require(uri.host != null && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null)
        require(uri.port == -1 || uri.port in 1..65535)
        require(uri.rawPath.matches(Regex("[a-zA-Z0-9_./~-]*")) && uri.path.split('/').none { it == ".." || it == "." })
        require(uri.scheme == "wss" || privateLan(uri.host))
        require(token.length in 1..4096 && token.matches(Regex("[A-Za-z0-9._~+/-]+=*")))
        return Request.Builder()
            .url("${base.trimEnd('/')}/mobile/ws")
            .header("Authorization", "Bearer $token")
            .build()
    }

    // Only canonical literals: neither DNS changes nor alternate number formats can expand this set.
    private fun privateLan(host: String): Boolean {
        val parts = host.split('.').map {
            val n = it.toIntOrNull() ?: return false
            if (n !in 0..255 || n.toString() != it) return false
            n
        }
        return parts.size == 4 && (parts[0] == 10 ||
            (parts[0] == 172 && parts[1] in 16..31) || (parts[0] == 192 && parts[1] == 168))
    }

    fun decode(raw: String): VoiceEvent {
        require(raw.length <= 65536)
        val json = try {
            JSONObject(raw)
        } catch (_: JSONException) {
            throw IllegalArgumentException("Invalid event")
        }
        val type = json.optString("type")
        return when (type) {
            "hello", "tts_end", "turn_done", "error" -> VoiceEvent(type)
            "state" -> VoiceEvent(type, json.optString("state"))
            "stt_partial", "stt_final", "reply_delta" ->
                VoiceEvent(type, json.optString("text", json.optString("delta")))
            "tts_start" -> {
                val format = json.optString("format")
                val rate = json.opt("sample_rate") as? Int
                val channels = json.opt("channels") as? Int
                require(format == "pcm16" || format == "mp3")
                require(rate != null && rate in 8000..96000 && channels != null && channels in 1..2)
                VoiceEvent(type, json.optString("sentence"), SpeechFormat(format, rate, channels))
            }
            else -> throw IllegalArgumentException("Unsupported event")
        }
    }
}
