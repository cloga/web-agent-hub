package cc.cloga.camera

import android.app.Activity
import android.app.AlertDialog
import android.text.InputType
import android.widget.ArrayAdapter
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.Locale

fun Activity.settingsDialog(current: Settings, saved: (Settings) -> Unit) {
    val margin = (20 * resources.displayMetrics.density).toInt()
    val fields = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(margin, margin, margin, margin)
    }
    fun label(res: Int) = fields.addView(TextView(this).apply { setText(res) })
    fun number(title: Int, initial: Int): EditText {
        label(title)
        return EditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            setText(String.format(Locale.ROOT, "%d", initial))
            fields.addView(this)
        }
    }
    fun <T> picker(title: Int, values: List<T>, value: T): Spinner {
        label(title)
        return Spinner(this).apply {
            adapter = ArrayAdapter(this@settingsDialog, android.R.layout.simple_spinner_dropdown_item, values)
            setSelection(values.indexOf(value))
            fields.addView(this)
        }
    }
    val port = number(R.string.port, current.port)
    val resolution = picker(R.string.resolution, Settings.sizes, current.resolution)
    val fps = picker(R.string.fps, Settings.rates, current.fps)
    val bitrate = number(R.string.bitrate, current.kbps)
    val auth = CheckBox(this).apply { setText(R.string.auth); isChecked = current.auth }
    val refresh = CheckBox(this).apply { setText(R.string.regenerate) }
    fields.addView(auth)
    fields.addView(refresh)
    label(R.string.auth_warning)
    val dialog = AlertDialog.Builder(this).setTitle(R.string.settings)
        .setView(ScrollView(this).apply { addView(fields) })
        .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.save, null).show()
    fun error(res: Int) = Toast.makeText(this, res, Toast.LENGTH_LONG).show()
    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        try {
            val next = Settings(port.text.toString().toInt(), Settings.sizes[resolution.selectedItemPosition],
                Settings.rates[fps.selectedItemPosition], bitrate.text.toString().toInt(),
                auth.isChecked, if (refresh.isChecked) Settings.newSecret() else current.secret)
            SettingsStore(this).save(next)
            saved(next)
            dialog.dismiss()
        } catch (_: IllegalArgumentException) {
            error(R.string.invalid)
        } catch (_: GeneralSecurityException) {
            error(R.string.settings_error)
        } catch (_: IOException) {
            error(R.string.settings_error)
        }
    }
}
