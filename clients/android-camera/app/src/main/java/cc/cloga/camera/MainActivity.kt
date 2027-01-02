package cc.cloga.camera

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PersistableBundle
import android.util.Size
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

class MainActivity : Activity(), ServiceConnection, SurfaceHolder.Callback {
    private var service: CameraStreamService? = null
    private var reveal = false
    private var visible = false
    private var ip: String? = null
    private var settings: Settings? = null
    private val panel by lazy { column() }
    private val preview by lazy { SurfaceView(this) }
    private val dimmer by lazy { View(this).apply { setBackgroundColor(0xb0000000.toInt()) } }
    private val status by lazy { label(15) }
    private val network by lazy { label(14) }
    private val rate by lazy { label(14) }
    private val url by lazy { label(16).apply { typeface = Typeface.MONOSPACE } }
    private val warning by lazy { label(13) }
    private val action by lazy { button(R.string.start) { toggle() } }
    private val lens by lazy { button(R.string.front) { service?.switchLens(); render() } }
    private val show by lazy { button(R.string.show) { reveal = !reveal; render() } }
    private val copy by lazy { button(R.string.copy) { copy(false) } }
    private val install by lazy { button(R.string.installer) { copy(true) } }
    private val edit by lazy {
        button(R.string.settings) {
            settings?.let { settingsDialog(it) { next -> settings = next; reveal = false; render() } }
        }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun label(sp: Int) = TextView(this).apply {
        textSize = sp.toFloat()
        setTextColor(Color.parseColor("#E3EAF4"))
        setPadding(dp(6), dp(7), dp(6), dp(7))
    }
    private fun button(title: Int, click: () -> Unit) = Button(this).apply {
        setText(title)
        isAllCaps = false
        setOnClickListener { click() }
    }
    private fun row(vararg children: View) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        children.forEach { addView(it, LinearLayout.LayoutParams(0, -2, 1f)) }
    }
    private fun card() = GradientDrawable().apply {
        setColor(Color.parseColor("#1C2737"))
        cornerRadius = dp(14).toFloat()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        settings = SettingsStore(this).readOrNull()
        val root = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#101722"))
            addView(panel)
            setOnApplyWindowInsetsListener { v, insets ->
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
                insets
            }
        }
        panel.setPadding(dp(16), dp(12), dp(16), dp(18))
        panel.addView(row(label(21).apply { setText(R.string.app_name) }, edit))
        panel.addView(status)
        panel.addView(row(network, rate).apply { background = card() })
        preview.holder.addCallback(this)
        panel.addView(FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(preview)
            addView(dimmer)
        }, -1, dp(200))
        action.textSize = 18f
        action.backgroundTintList = android.content.res.ColorStateList.valueOf(Color.parseColor("#2563B5"))
        panel.addView(action, -1, dp(60))
        panel.addView(row(lens, CheckBox(this).apply {
            setText(R.string.dim)
            setOnCheckedChangeListener { _, dim -> dimmer.visibility = if (dim) View.VISIBLE else View.GONE }
        }))
        dimmer.visibility = View.GONE
        panel.addView(column().apply {
            background = card()
            setPadding(dp(8), dp(6), dp(8), dp(8))
            addView(label(13).apply { setText(R.string.url_title) })
            addView(url)
            addView(row(show, copy))
            addView(install)
        })
        panel.addView(warning)
        setContentView(root)
        render()
    }

    private val update = object : Runnable {
        override fun run() {
            render()
            panel.postDelayed(this, 1000)
        }
    }

    private fun render() {
        val camera = service
        val running = camera?.running == true
        val config = settings
        ip = lanIp()
        val state = if (config == null) R.string.settings_error else camera?.state ?: R.string.idle
        status.text = getString(R.string.status, getString(state), camera?.viewers ?: 0)
        network.text = ip ?: getString(R.string.network_error)
        rate.text = getString(R.string.rate, camera?.fps ?: 0, camera?.kbps ?: 0)
        action.isEnabled = camera != null && (running || (config != null && ip != null))
        action.setText(if (running) R.string.stop else R.string.start)
        lens.setText(if (camera?.front == true) R.string.back else R.string.front)
        lens.isEnabled = camera != null
        edit.isEnabled = !running && config != null
        preview.visibility = if (running) View.VISIBLE else View.INVISIBLE
        url.text = ip?.let { config?.url(it, reveal) } ?: "—"
        show.isEnabled = config?.auth == true && ip != null
        show.setText(if (reveal) R.string.hide else R.string.show)
        copy.isEnabled = ip != null && config != null
        install.isEnabled = copy.isEnabled
        warning.setText(if (config?.auth == false) R.string.no_auth else R.string.auth_warning)
    }

    private fun copy(template: Boolean) {
        val config = settings ?: return
        val host = ip ?: return
        val text = if (template) config.installer(host) else config.url(host, true)
        val clip = ClipData.newPlainText(getString(R.string.app_name), text)
        if (!template && Build.VERSION.SDK_INT >= 33)
            clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        Toast.makeText(this, R.string.copied, Toast.LENGTH_SHORT).show()
    }

    private fun toggle() {
        if (service?.running == true) {
            service?.stop()
            render()
            return
        }
        val missing = mutableListOf(Manifest.permission.CAMERA)
        if (Build.VERSION.SDK_INT >= 33) missing.add(Manifest.permission.POST_NOTIFICATIONS)
        missing.removeAll { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) begin()
        else AlertDialog.Builder(this).setTitle(R.string.permission_title).setMessage(R.string.permission_info)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.allow) { _, _ -> requestPermissions(missing.toTypedArray(), 1) }.show()
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code != 1 || results.isEmpty()) return
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) begin()
        else Toast.makeText(this, R.string.permission_error, Toast.LENGTH_LONG).show()
    }

    private fun begin() {
        action.isEnabled = false
        edit.isEnabled = false
        startForegroundService(Intent(this, CameraStreamService::class.java).setAction(CameraStreamService.START))
    }

    override fun onStart() {
        super.onStart()
        bindService(Intent(this, CameraStreamService::class.java), this, BIND_AUTO_CREATE)
        update.run()
    }
    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        service = (binder as CameraStreamService.LocalBinder).service
        render()
        attach()
    }
    override fun onServiceDisconnected(name: ComponentName) { service = null; render() }
    override fun onResume() { super.onResume(); visible = true; attach() }
    override fun onPause() {
        visible = false
        reveal = false
        render()
        detach()
        super.onPause()
    }
    override fun onStop() {
        panel.removeCallbacks(update)
        unbindService(this)
        service = null
        super.onStop()
    }
    private fun attach() {
        val holder = preview.holder
        if (visible && holder.surface.isValid)
            service?.preview(holder.surface, Size(holder.surfaceFrame.width(), holder.surfaceFrame.height()))
    }
    private fun detach() { service?.preview(null, Size(0, 0)) }
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = attach()
    override fun surfaceCreated(holder: SurfaceHolder) = Unit
    override fun surfaceDestroyed(holder: SurfaceHolder) = detach()
}
