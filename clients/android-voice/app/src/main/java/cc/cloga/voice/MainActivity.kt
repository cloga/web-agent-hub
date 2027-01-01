package cc.cloga.voice

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import cc.cloga.voice.TurnState.*
import cc.cloga.voice.databinding.ActivityMainBinding
import cc.cloga.voice.databinding.SettingsBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONException
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException

class MainActivity : AppCompatActivity() {
    private lateinit var ui: ActivityMainBinding
    private lateinit var session: VoiceSession
    private val store by lazy { SecureConfigStore(this) }
    private val audio by lazy { requireNotNull(getSystemService(AudioManager::class.java)) }
    private var config: VoiceConfig? = null
    private var settings: AlertDialog? = null
    private var askedBluetooth = false
    private var loaded = false
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) = render()
        override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) = render()
    }
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        ui.notice.text = when {
            !granted(Manifest.permission.RECORD_AUDIO) -> "Allow microphone access in system settings"
            needsBluetooth() -> "Bluetooth unavailable. Press again to use the phone mic"
            else -> "Microphone ready. Press again to talk"
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        ui = ActivityMainBinding.inflate(layoutInflater)
        setContentView(ui.root)
        ViewCompat.setOnApplyWindowInsetsListener(ui.root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        session = VoiceSession(this, lifecycleScope, ::render)
        ui.settings.setOnClickListener { showSettings() }
        ui.stop.setOnClickListener { session.cancel() }
        ui.talk.setOnClickListener {
            when {
                config == null -> showSettings()
                session.state == DISCONNECTED -> config?.let(session::connect)
                session.state == RECORDING -> session.release()
                else -> startTalking()
            }
        }
        ui.talk.setOnTouchListener { button, event ->
            if (config?.tap != false || session.state == DISCONNECTED) return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    button.isPressed = true
                    startTalking()
                }
                MotionEvent.ACTION_UP -> {
                    button.isPressed = false
                    if (session.state == RECORDING) button.performClick()
                }
                MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
                    button.isPressed = false
                    if (session.state == RECORDING) session.cancel()
                }
            }
            true
        }
        render()
        lifecycleScope.launch {
            accessSettings { config = withContext(Dispatchers.IO) { store.load() } }
            loaded = true
            render()
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) config?.let(session::connect)
        }
    }

    override fun onStart() {
        super.onStart()
        audio.registerAudioDeviceCallback(devices, null)
        config?.let(session::connect)
    }

    override fun onPause() {
        if (session.state != DISCONNECTED && session.state != IDLE) session.cancel()
        super.onPause()
    }

    override fun onStop() {
        settings?.dismiss()
        audio.unregisterAudioDeviceCallback(devices)
        session.disconnect()
        super.onStop()
    }

    private fun granted(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun needsBluetooth() = Build.VERSION.SDK_INT >= 31 && config?.bluetooth == true &&
        !granted(Manifest.permission.BLUETOOTH_CONNECT)

    private fun startTalking() {
        val current = config ?: return
        val missing = mutableListOf<String>()
        if (!granted(Manifest.permission.RECORD_AUDIO)) missing.add(Manifest.permission.RECORD_AUDIO)
        if (needsBluetooth() && !askedBluetooth) {
            askedBluetooth = true
            missing.add(Manifest.permission.BLUETOOTH_CONNECT)
        }
        if (missing.isEmpty()) session.press(current) else permissions.launch(missing.toTypedArray())
    }

    private fun render() {
        val state = session.state
        val tap = config?.tap == true
        ui.status.setText(when (state) {
            DISCONNECTED -> R.string.disconnected
            IDLE -> R.string.idle
            RECORDING -> R.string.recording
            THINKING -> R.string.thinking
            SPEAKING -> R.string.speaking
        })
        ui.route.text = session.route
        ui.notice.text = session.notice
        ui.settings.isEnabled = loaded && (state == IDLE || state == DISCONNECTED)
        ui.stop.visibility = if (state == IDLE || state == DISCONNECTED) View.INVISIBLE else View.VISIBLE
        ui.talk.isEnabled = loaded && state != THINKING && state != SPEAKING
        ui.talk.setText(when {
            config == null -> R.string.setup
            state == DISCONNECTED -> R.string.connect
            state == RECORDING -> if (tap) R.string.send else R.string.release
            else -> if (tap) R.string.tap else R.string.hold
        })
        if (ui.transcript.text.toString() != session.transcript || ui.reply.text.toString() != session.reply) {
            ui.transcript.text = session.transcript
            ui.reply.text = session.reply
            ui.scroll.post { ui.scroll.fullScroll(View.FOCUS_DOWN) }
        }
    }

    private fun showSettings() {
        val form = SettingsBinding.inflate(layoutInflater)
        val saved = config
        if (saved != null) {
            form.gateway.setText(saved.gateway)
            form.token.setHint(R.string.saved_token)
            form.bluetooth.isChecked = saved.bluetooth
            form.hfp.isChecked = saved.hfp
            form.tap.isChecked = saved.tap
        }
        form.hfp.isEnabled = form.bluetooth.isChecked
        form.bluetooth.setOnCheckedChangeListener { _, checked ->
            form.hfp.isEnabled = checked
            if (!checked) form.hfp.isChecked = false
        }
        val dialog = AlertDialog.Builder(this).setTitle(R.string.settings).setView(form.root)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.save, null).create()
        settings = dialog
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        var probe: VoiceSocket? = null
        dialog.setOnDismissListener {
            probe?.close()
            settings = null
        }
        dialog.show()

        fun readForm(): VoiceConfig? {
            val base = form.gateway.text.toString().trim()
            val token = form.token.text.toString().ifEmpty { saved?.takeIf { it.gateway == base }?.token.orEmpty() }
            try {
                VoiceWireProtocol.request(base, token)
            } catch (_: IllegalArgumentException) {
                form.result.setText(R.string.invalid_settings)
                return null
            }
            return VoiceConfig(base, token, form.bluetooth.isChecked, form.hfp.isChecked, form.tap.isChecked)
        }

        form.test.setOnClickListener {
            probe?.close()
            val draft = readForm() ?: return@setOnClickListener
            form.result.setText(R.string.testing)
            probe = VoiceSocket(lifecycleScope, {
                form.result.setText(if (it.type == "hello") R.string.connected else R.string.unexpected_reply)
                probe?.close()
            }, {}, { form.result.text = it })
            probe?.open(VoiceWireProtocol.request(draft.gateway, draft.token))
        }
        val save = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        save.setOnClickListener {
            val draft = readForm() ?: return@setOnClickListener
            save.isEnabled = false
            lifecycleScope.launch {
                val ok = accessSettings {
                    withContext(Dispatchers.IO) { store.save(draft) }
                    config = draft
                    askedBluetooth = false
                    dialog.dismiss()
                    if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) session.connect(draft)
                }
                if (!ok) {
                    form.result.setText(R.string.save_failed)
                    save.isEnabled = true
                }
            }
        }
    }

    private suspend fun accessSettings(block: suspend () -> Unit): Boolean {
        try {
            block()
            return true
        } catch (_: GeneralSecurityException) {
            session.disconnect("Cannot unlock settings. Re-enter credentials")
        } catch (_: ProviderException) {
            session.disconnect("Keystore unavailable")
        } catch (_: IOException) {
            session.disconnect("Cannot access settings")
        } catch (_: JSONException) {
            session.disconnect("Invalid settings. Re-enter credentials")
        } catch (_: IllegalArgumentException) {
            session.disconnect("Invalid settings. Re-enter credentials")
        }
        return false
    }
}
