@file:Suppress("DEPRECATION")

package cc.cloga.voice

import android.Manifest
import android.content.Context
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

class AudioRouteController(private val context: Context) {
    private val audio = requireNotNull(context.getSystemService(AudioManager::class.java))
    private var requested = false
    var headset = false
        private set

    private fun AudioDeviceInfo.bluetoothMic() =
        type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
            (Build.VERSION.SDK_INT >= 31 && type == AudioDeviceInfo.TYPE_BLE_HEADSET)

    private fun AudioDeviceInfo.wired() = type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
        type == AudioDeviceInfo.TYPE_USB_HEADSET || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES

    fun output(): String {
        val devices = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        return when {
            headset -> "Bluetooth call"
            devices.any { it.wired() } -> "Wired headset"
            devices.any { it.bluetoothMic() || it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP } -> "Bluetooth"
            else -> "Speaker"
        }
    }

    private suspend fun requestHeadset(enabled: Boolean): Boolean {
        val permitted = Build.VERSION.SDK_INT < 31 ||
            context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
        if (!AudioRoutePolicy.tryBluetooth(enabled, permitted)) return false
        val device = if (Build.VERSION.SDK_INT >= 31) {
            audio.availableCommunicationDevices.firstOrNull { it.bluetoothMic() }
        } else {
            audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.bluetoothMic() }
                ?: audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { it.bluetoothMic() }
        } ?: return false
        val requestStarted = SystemClock.elapsedRealtime()
        requested = if (Build.VERSION.SDK_INT >= 31) {
            audio.setCommunicationDevice(device)
        } else {
            audio.startBluetoothSco()
            true
        }
        while (true) {
            val confirmed = if (Build.VERSION.SDK_INT >= 31) {
                audio.communicationDevice?.id == device.id
            } else {
                audio.isBluetoothScoOn || context.registerReceiver(null,
                    IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED))
                    ?.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1) == AudioManager.SCO_AUDIO_STATE_CONNECTED
            }
            when (AudioRoutePolicy.decide(requested, confirmed, SystemClock.elapsedRealtime() - requestStarted)) {
                RouteDecision.HEADSET -> return true
                RouteDecision.PHONE -> return false
                RouteDecision.WAIT -> delay(30)
            }
        }
    }

    fun clear() {
        headset = false
        if (!requested) return
        requested = false
        // Own only the route request, never global mode. Normal media resumes on release.
        try {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else audio.stopBluetoothSco()
        } catch (_: SecurityException) {
            Log.w("AudioRoute", "No permission to release the headset route")
        } catch (_: IllegalStateException) {
            Log.w("AudioRoute", "Headset route unavailable during release")
        }
    }

    suspend fun capture(enabled: Boolean, route: (String) -> Unit, frame: (ByteArray) -> Unit) {
        headset = try {
            requestHeadset(enabled)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IllegalStateException) {
            false
        } catch (_: SecurityException) {
            false
        } catch (_: IllegalArgumentException) {
            false // The selected device can disappear between enumeration and selection.
        }
        if (headset) {
            try {
                readMicrophone(true, false, route, frame)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: IllegalStateException) {
                // A profile change or headset loss can invalidate a live AudioRecord.
            } catch (_: IllegalArgumentException) {
                // Some headset drivers reject 16 kHz mono input.
            } catch (_: SecurityException) {
                // A revoked headset grant must not prevent phone capture.
            }
        }
        val fallback = requested
        clear()
        currentCoroutineContext().ensureActive()
        AudioRoutePolicy.capturePhone(fallback) { phoneOnly ->
            readMicrophone(false, phoneOnly, route, frame)
        }
    }

    private suspend fun readMicrophone(
        bluetooth: Boolean,
        phoneOnly: Boolean,
        route: (String) -> Unit,
        frame: (ByteArray) -> Unit
    ) = withContext(Dispatchers.IO) {
        val inputs = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
        val preferred = if (bluetooth) inputs.firstOrNull { it.bluetoothMic() }
        else inputs.firstOrNull { !phoneOnly && it.wired() }
            ?: inputs.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
        check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
        val channel = AudioFormat.CHANNEL_IN_MONO
        val pcm = AudioFormat.ENCODING_PCM_16BIT
        val min = AudioRecord.getMinBufferSize(16000, channel, pcm)
        check(min > 0)
        val recorder = AudioRecord(
            if (bluetooth) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.VOICE_RECOGNITION,
            16000, channel, pcm, maxOf(min, 1920 * 4)
        )
        try {
            check(recorder.state == AudioRecord.STATE_INITIALIZED)
            if (preferred != null) check(recorder.setPreferredDevice(preferred))
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            var lastRead = SystemClock.elapsedRealtime()
            val window = CaptureWindow(bluetooth, lastRead)
            var lastDevice = -1
            val buffer = ByteArray(1920)
            var size = 0
            while (true) {
                currentCoroutineContext().ensureActive()
                val count = recorder.read(buffer, size, buffer.size - size, AudioRecord.READ_NON_BLOCKING)
                check(count >= 0)
                if (count == 0) {
                    check(SystemClock.elapsedRealtime() - lastRead < 1000)
                    delay(10)
                    continue
                }
                size += count
                if (size < buffer.size) {
                    check(SystemClock.elapsedRealtime() - lastRead < 1000)
                    continue
                }
                lastRead = SystemClock.elapsedRealtime()
                size = 0
                val actual = recorder.routedDevice
                when (window.frame(lastRead, actual?.bluetoothMic())) {
                    CaptureDecision.DISCARD -> continue
                    CaptureDecision.RETRY, CaptureDecision.FALLBACK -> break
                    CaptureDecision.READ -> Unit
                }
                withContext(Dispatchers.Main.immediate) {
                    if (lastDevice != (actual?.id ?: 0)) {
                        lastDevice = actual?.id ?: 0
                        route(when {
                            bluetooth -> "Bluetooth mic"
                            actual?.wired() == true -> "Wired mic"
                            else -> "Phone mic"
                        })
                    }
                    frame(buffer.copyOf())
                }
            }
        } finally {
            try {
                if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) recorder.stop()
            } finally {
                recorder.release()
            }
        }
    }
}
