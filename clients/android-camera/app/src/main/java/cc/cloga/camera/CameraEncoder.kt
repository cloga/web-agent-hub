package cc.cloga.camera

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.display.DisplayManager
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Display
import android.view.Surface
import java.io.Closeable
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

class CameraEncoder(
    context: Context,
    private val settings: Settings,
    private val server: RtspServer,
    private val failed: (Int) -> Unit
) : Closeable {
    private val manager = context.getSystemService(CameraManager::class.java)
    private val displays = context.getSystemService(DisplayManager::class.java)
    private val thread = HandlerThread("Camera encoder").apply { start() }
    private val handler = Handler(thread.looper)
    private val size = Size.parseSize(settings.resolution)
    private val renderer = CameraRenderer(size, settings.fps)
    private var codec: MediaCodec? = null
    private var input: Surface? = null
    private var target: Surface? = null
    private var device: CameraDevice? = null
    private var generation = 0
    private var opening = 0
    private var released = false
    private var front = false
    private var sensor = 0
    private var buffer = size
    private var rotation = -1
    @Volatile private var closed = false
    val frames = AtomicLong()
    val bytes = AtomicLong()

    private fun guarded(block: () -> Unit) {
        if (closed) return
        try {
            block()
        } catch (_: CameraAccessException) {
            failed(R.string.camera_error)
        } catch (_: SecurityException) {
            failed(R.string.permission_error)
        } catch (_: IOException) {
            failed(R.string.encoder_error)
        } catch (_: IllegalStateException) {
            failed(R.string.encoder_error)
        } catch (_: IllegalArgumentException) {
            failed(R.string.encoder_error)
        }
    }

    private fun post(block: () -> Unit) { handler.post { guarded(block) } }

    fun start(useFront: Boolean) = post {
        val mime = MediaFormat.MIMETYPE_VIDEO_AVC
        val info = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstOrNull { candidate ->
            if (!candidate.isEncoder || mime !in candidate.supportedTypes) return@firstOrNull false
            if (Build.VERSION.SDK_INT >= 29) {
                if (!candidate.isHardwareAccelerated) return@firstOrNull false
            } else if (candidate.name.startsWith("OMX.google.", true) ||
                candidate.name.startsWith("c2.android.", true)) return@firstOrNull false
            val caps = candidate.getCapabilitiesForType(mime)
            MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface in caps.colorFormats &&
                caps.videoCapabilities?.areSizeAndRateSupported(size.width, size.height, settings.fps.toDouble()) == true
        } ?: return@post failed(R.string.encoder_error)
        val profiles = info.getCapabilitiesForType(mime).profileLevels.map { it.profile }
        val format = MediaFormat.createVideoFormat(mime, size.width, size.height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, settings.kbps * 1000)
            setInteger(MediaFormat.KEY_FRAME_RATE, settings.fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 200_000L)
            if (Build.VERSION.SDK_INT >= 29) setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
            val baseline = MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline
            val main = MediaCodecInfo.CodecProfileLevel.AVCProfileMain
            setInteger(MediaFormat.KEY_PROFILE, if (baseline !in profiles && main in profiles) main else baseline)
        }
        val encoder = MediaCodec.createByCodecName(info.name)
        codec = encoder
        encoder.setCallback(output, handler)
        encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = encoder.createInputSurface()
        input = surface
        encoder.start()
        target = renderer.open(surface, handler) {
            guarded {
                orient()
                renderer.render()
            }
        }
        openCamera(useFront)
    }

    private fun ByteBuffer.nals() = annexB(ByteArray(remaining()).also { get(it) })

    private val output = object : MediaCodec.Callback() {
        override fun onInputBufferAvailable(codec: MediaCodec, index: Int) = Unit
        override fun onError(codec: MediaCodec, error: MediaCodec.CodecException) = failed(R.string.encoder_error)
        override fun onOutputFormatChanged(codec: MediaCodec, format: MediaFormat) = guarded {
            for (key in listOf("csd-0", "csd-1")) {
                format.getByteBuffer(key)?.duplicate()?.let { server.publish(it.nals(), 0) }
            }
        }
        override fun onOutputBufferAvailable(codec: MediaCodec, index: Int, info: MediaCodec.BufferInfo) = guarded {
            try {
                if (info.size > 0) {
                    val nals = checkNotNull(codec.getOutputBuffer(index)).nals()
                    server.publish(nals, info.presentationTimeUs)
                    if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                        frames.incrementAndGet()
                        bytes.addAndGet(info.size.toLong())
                    }
                }
            } finally {
                codec.releaseOutputBuffer(index, false)
            }
        }
    }

    fun requestSyncFrame() = post {
        codec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
    }

    fun preview(surface: Surface?, dimensions: Size) = post { renderer.preview(surface, dimensions) }
    fun switchLens(useFront: Boolean) = post { openCamera(useFront) }

    private fun orient() {
        val degrees = (displays.getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: Surface.ROTATION_0) * 90
        val angle = (sensor + (if (front) degrees else -degrees) + 360) % 360
        if (angle != rotation) {
            renderer.lens(buffer, angle)
            rotation = angle
        }
    }

    @SuppressLint("MissingPermission") // Checked while the Activity is visible, before starting the service.
    private fun openCamera(useFront: Boolean) {
        val facing = if (useFront) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
        val id = manager.cameraIdList.firstOrNull {
            manager.getCameraCharacteristics(it)[CameraCharacteristics.LENS_FACING] == facing
        } ?: return failed(R.string.camera_error)
        val traits = manager.getCameraCharacteristics(id)
        val map = checkNotNull(traits[CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP])
        val outputs = map.getOutputSizes(android.graphics.SurfaceTexture::class.java)
        val current = ++generation
        device?.close()
        device = null
        buffer = outputs.minBy { abs(it.width - size.width) + abs(it.height - size.height) }
        front = useFront
        sensor = checkNotNull(traits[CameraCharacteristics.SENSOR_ORIENTATION])
        rotation = -1
        orient()
        val callback = object : CameraDevice.StateCallback() {
            private var pending = true
            private fun openedOrFailed() {
                if (pending) opening--
                pending = false
                if (released && opening == 0) thread.quitSafely()
            }
            override fun onDisconnected(camera: CameraDevice) {
                camera.close()
                openedOrFailed()
                if (!closed && current == generation) failed(R.string.camera_error)
            }
            override fun onError(camera: CameraDevice, error: Int) = onDisconnected(camera)
            override fun onOpened(camera: CameraDevice) {
                openedOrFailed()
                if (closed || current != generation) return camera.close()
                device = camera
                guarded { capture(camera, traits) }
            }
        }
        manager.openCamera(id, callback, handler)
        opening++
    }

    @Suppress("DEPRECATION")
    private fun capture(camera: CameraDevice, traits: CameraCharacteristics) {
        val surface = checkNotNull(target)
        val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
            addTarget(surface)
            traits[CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES]
                ?.filter { it.upper >= settings.fps }
                ?.minByOrNull { it.upper - settings.fps + abs(it.lower - settings.fps) }
                ?.let { set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, it) }
        }.build()
        camera.createCaptureSession(listOf(surface), object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                if (closed || device !== camera) return session.close()
                guarded {
                    session.setRepeatingRequest(request, null, handler)
                    requestSyncFrame()
                }
            }
            override fun onConfigureFailed(session: CameraCaptureSession) {
                if (!closed && device === camera) failed(R.string.camera_error)
            }
        }, handler)
    }

    override fun close() {
        closed = true
        handler.post {
            device?.close()
            target?.release()
            renderer.close()
            input?.release()
            codec?.release()
            released = true
            // A pending open must still deliver its camera so the callback can close it.
            if (opening == 0) thread.quitSafely()
        }
    }
}
