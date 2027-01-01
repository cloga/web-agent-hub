package cc.cloga.voice

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class VoiceConfig(
    val gateway: String,
    val token: String,
    val bluetooth: Boolean,
    val hfp: Boolean,
    val tap: Boolean
)

class SecureConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("voice", Context.MODE_PRIVATE)
    private val alias = "voice-settings-v1"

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

    fun save(config: VoiceConfig) {
        val plain = JSONObject()
            .put("gateway", config.gateway).put("token", config.token)
            .put("bluetooth", config.bluetooth).put("hfp", config.hfp).put("tap", config.tap)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = cipher.doFinal(plain.toString().toByteArray())
        val blob = Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)
        if (!prefs.edit().putString("settings", blob).commit()) throw IOException("Settings not saved")
    }

    fun load(): VoiceConfig? {
        val blob = prefs.getString("settings", null) ?: return null
        val bytes = Base64.decode(blob, Base64.NO_WRAP)
        require(bytes.size >= 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        val json = JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
        return VoiceConfig(json.getString("gateway"), json.getString("token"),
            json.getBoolean("bluetooth"), json.getBoolean("hfp"), json.getBoolean("tap"))
    }
}
