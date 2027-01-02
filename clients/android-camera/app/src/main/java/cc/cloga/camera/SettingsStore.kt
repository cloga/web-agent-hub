package cc.cloga.camera

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.IOException
import java.security.KeyStore
import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject
import org.json.JSONException

class Settings(
    val port: Int = 8554,
    val resolution: String = "1280x720",
    val fps: Int = 15,
    val kbps: Int = 1500,
    val auth: Boolean = true,
    val secret: String = newSecret()
) {
    companion object {
        val sizes = listOf("640x360", "1280x720", "1920x1080")
        val rates = listOf(5, 10, 15, 30)
        fun newSecret(): String = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(ByteArray(12).also { SecureRandom().nextBytes(it) })
    }

    init {
        require(port in 1024..65535 && resolution in sizes && fps in rates && kbps in 500..4000)
        require(secret.matches(Regex("[a-zA-Z0-9_-]{16}")))
    }

    fun url(ip: String, reveal: Boolean): String {
        val credentials = if (auth) "cam:${if (reveal) secret else "••••••••"}@" else ""
        return "rtsp://$credentials$ip:$port${RtspServer.PATH}"
    }

    fun installer(ip: String): String {
        val source = "rtsp://${if (auth) "cam:<SECRET>@" else ""}$ip:$port${RtspServer.PATH}"
        return "bash adapters/camera-device/scripts/install-ubuntu-systemd.sh --instance phone " +
            "--stream-port 18793 --device-id camera-phone --display-name 'Hub Camera' --source '$source'"
    }
}

class SettingsStore(context: Context) {
    private val prefs = context.getSharedPreferences("camera", Context.MODE_PRIVATE)
    private val alias = "camera-settings-v1"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
        }.generateKey()
    }

    fun save(settings: Settings) {
        val plain = with(settings) {
            JSONObject().put("port", port).put("resolution", resolution).put("fps", fps)
                .put("kbps", kbps).put("auth", auth).put("secret", secret)
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val blob = Base64.getEncoder().encodeToString(cipher.iv + cipher.doFinal(plain.toString().toByteArray()))
        if (!prefs.edit().putString("settings", blob).commit()) throw IOException("Settings not saved")
    }

    fun readOrNull(): Settings? = try {
        load()
    } catch (_: GeneralSecurityException) {
        null
    } catch (_: IOException) {
        null
    } catch (_: JSONException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }

    private fun load(): Settings {
        val blob = prefs.getString("settings", null) ?: return Settings().also(::save)
        val bytes = Base64.getDecoder().decode(blob)
        require(bytes.size >= 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        val json = JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
        return Settings(json.getInt("port"), json.getString("resolution"), json.getInt("fps"),
            json.getInt("kbps"), json.getBoolean("auth"), json.getString("secret"))
    }
}
