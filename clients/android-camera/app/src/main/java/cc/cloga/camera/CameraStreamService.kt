package cc.cloga.camera

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Binder
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Size
import android.view.Surface
import java.io.IOException
import java.net.Inet4Address

fun Context.lanIp(): String? {
    val manager = getSystemService(ConnectivityManager::class.java)
    val network = manager.activeNetwork ?: return null
    val caps = manager.getNetworkCapabilities(network) ?: return null
    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
        !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)))
        return null
    return manager.getLinkProperties(network)?.linkAddresses?.map { it.address }?.filterIsInstance<Inet4Address>()
        ?.mapNotNull { it.hostAddress }?.firstOrNull { it != "127.0.0.1" && NetworkPolicy.allowed(it) }
}

class CameraStreamService : Service() {
    companion object {
        const val START = "cc.cloga.camera.START"
        private const val STOP = "cc.cloga.camera.STOP"
        private const val CHANNEL = "stream"
    }

    inner class LocalBinder : Binder() { val service get() = this@CameraStreamService }
    override fun onBind(intent: Intent) = LocalBinder()
    private val handler = Handler(Looper.getMainLooper())
    private var encoder: CameraEncoder? = null
    private var server: RtspServer? = null
    private var wake: PowerManager.WakeLock? = null
    private var surface: Surface? = null
    private var dimensions = Size(0, 0)
    private var lastTick = 0L
    private var renewAt = 0L
    private var lastViewers = -1
    private var emptyTicks = 0
    private var generation = 0
    private var address = ""
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    val running get() = server != null
    val viewers get() = server?.viewers ?: 0
    var front = false
        private set
    var state = R.string.idle
        private set
    var fps = 0
        private set
    var kbps = 0
        private set

    fun preview(value: Surface?, size: Size) {
        surface = value
        dimensions = size
        encoder?.preview(value, size)
    }

    fun switchLens() {
        front = !front
        encoder?.switchLens(front)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            START -> if (!running) start()
            STOP -> stop()
        }
        return START_NOT_STICKY
    }

    private fun start() {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
            return stop(R.string.permission_error)
        state = R.string.starting
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel), NotificationManager.IMPORTANCE_LOW))
        try {
            startForeground(1, notification())
            address = lanIp() ?: return stop(R.string.network_error)
            val settings = SettingsStore(this).readOrNull() ?: return stop(R.string.settings_error)
            val current = ++generation
            fun fail(error: Int) { handler.post { if (generation == current) stop(error) } }
            val stream = RtspServer(address, settings.port, settings.secret.takeIf { settings.auth }, settings.fps,
                { fail(R.string.network_error) }) {
                handler.post { if (generation == current) encoder?.requestSyncFrame() }
            }
            server = stream
            wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "HubCamera:stream").apply {
                setReferenceCounted(false)
                acquire(600_000L)
            }
            encoder = CameraEncoder(this, settings, stream, ::fail).also {
                it.start(front)
                it.preview(surface, dimensions)
            }
            lastTick = SystemClock.elapsedRealtime()
            renewAt = lastTick + 300_000L
            emptyTicks = 0
            lastViewers = -1
            handler.postDelayed(tick, 1000)
        } catch (_: IOException) {
            stop(R.string.port_error)
        } catch (_: SecurityException) {
            stop(R.string.permission_error)
        } catch (_: IllegalStateException) {
            stop(R.string.camera_error)
        }
    }

    private val tick = object : Runnable {
        override fun run() {
            val camera = encoder ?: return
            if (address != lanIp()) return stop(R.string.network_error)
            val now = SystemClock.elapsedRealtime()
            val elapsed = (now - lastTick).coerceAtLeast(1)
            lastTick = now
            fps = ((camera.frames.getAndSet(0) * 1000 + elapsed / 2) / elapsed).toInt()
            kbps = (camera.bytes.getAndSet(0) * 8 / elapsed).toInt()
            emptyTicks = if (fps > 0) 0 else emptyTicks + 1
            if (emptyTicks >= 8) return stop(R.string.encoder_error)
            if ((fps > 0 && state != R.string.live) || lastViewers != viewers) {
                if (fps > 0) state = R.string.live
                lastViewers = viewers
                startForeground(1, notification())
            }
            if (now >= renewAt) {
                wake?.acquire(600_000L)
                renewAt = now + 300_000L
            }
            handler.postDelayed(this, 1000)
        }
    }

    private fun notification(): Notification {
        val stop = PendingIntent.getService(this, 0, Intent(this, javaClass).setAction(STOP), PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true).setOnlyAlertOnce(true)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.status, getString(state), viewers))
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.stop), stop).build()).build()
    }

    fun stop(reason: Int = R.string.idle) {
        generation++
        handler.removeCallbacks(tick)
        server?.close()
        server = null
        encoder?.close()
        encoder = null
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        state = reason
        fps = 0
        kbps = 0
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        stop()
        super.onDestroy()
    }
}
