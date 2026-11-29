package dev.wingmate.mobile.remote

import android.content.DialogInterface
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.ssh.SshTarget
import dev.wingmate.mobile.theme.dp
import java.io.ByteArrayOutputStream

internal class SshDialogs(
    private val activity: ComponentActivity,
    private val profiles: SshProfiles,
    private val connect: (SshProfile, String?, ByteArray?, Boolean) -> Unit,
) {
    private val labels = ConnectionStrings(activity)
    private var onKey: ((ByteArray?) -> Unit)? = null
    private val picker =
        activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            val callback = onKey
            onKey = null
            if (uri == null || callback == null) return@registerForActivityResult
            Thread {
                val key = runCatching {
                    activity.contentResolver.openInputStream(uri)?.use { input ->
                        val output = ByteArrayOutputStream()
                        val chunk = ByteArray(4096)
                        while (true) {
                            val count = input.read(chunk)
                            if (count == -1) break
                            check(output.size() + count <= 128 * 1024)
                            output.write(chunk, 0, count)
                        }
                        output.toByteArray().takeIf { it.isNotEmpty() }
                    }
                }
                    .getOrNull()
                activity.runOnUiThread { if (!activity.isDestroyed) callback(key) }
            }
                .start()
        }

    fun open() {
        val saved = profiles.entries()
        if (saved.isEmpty()) return form()
        AlertDialog.Builder(activity)
            .setTitle(labels["ssh.title"])
            .setItems(saved.map(SshProfile::name).toTypedArray()) { _, index ->
                actions(saved[index])
            }
            .setPositiveButton(labels["ssh.add"]) { _, _ -> form() }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    private fun actions(profile: SshProfile) {
        val items = arrayOf(labels["ssh.connect"], labels["ssh.edit"], labels["connection.delete"])
        AlertDialog.Builder(activity)
            .setTitle(profile.name)
            .setItems(items) { _, index ->
                when (index) {
                    0 -> select(profile)
                    1 -> form(profile, editing = true)
                    2 ->
                        AlertDialog.Builder(activity)
                            .setTitle(labels["connection.delete"])
                            .setMessage(labels["ssh.deleteConfirm"])
                            .setPositiveButton(labels["connection.delete"]) { _, _ ->
                                profiles.remove(profile.id)
                            }
                            .setNegativeButton(labels["common.cancel"], null)
                            .show()
                }
            }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    fun select(profile: SshProfile) {
        if (!profile.hasSecret) return form(profile)
        AlertDialog.Builder(activity)
            .setTitle(profile.name)
            .setMessage(profile.target.address)
            .setPositiveButton(labels["ssh.connect"]) { _, _ -> connect(profile, null, null, true) }
            .setNeutralButton(labels["ssh.reenter"]) { _, _ -> form(profile) }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    fun form(profile: SshProfile? = null, editing: Boolean = false) {
        val target = profile?.target
        val body =
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(activity.dp(22), 0, activity.dp(22), 0)
            }
        fun field(label: String, value: String? = null, type: Int = InputType.TYPE_CLASS_TEXT) =
            EditText(activity).apply {
                hint = labels[label]
                contentDescription = hint
                setSingleLine()
                inputType = type
                setText(value.orEmpty())
                body.addView(this)
            }
        val host = field("ssh.host", target?.host)
        val port = field("ssh.port", (target?.port ?: 22).toString(), InputType.TYPE_CLASS_NUMBER)
        val user = field("ssh.user", target?.username)
        val executable = field("ssh.executable", target?.executable)
        val label = field("ssh.label", profile?.label)
        val useKey =
            CheckBox(activity).apply {
                text = labels["ssh.privateKey"]
                isChecked = profile?.privateKey == true
                body.addView(this)
            }
        var key: ByteArray? = null
        val fileButton = Button(activity).apply { body.addView(this) }
        val secret =
            field(
                "ssh.password",
                type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD,
            )
        val remember =
            CheckBox(activity).apply {
                isChecked = true
                body.addView(this)
            }
        val error = TextView(activity).apply { body.addView(this) }
        val locked = profile != null && !editing
        listOf(host, port, user, executable, label, useKey).forEach { it.isEnabled = !locked }
        fun refresh() {
            fileButton.visibility = if (useKey.isChecked && !editing) View.VISIBLE else View.GONE
            fileButton.text = labels[if (key == null) "ssh.pickKey" else "ssh.keySelected"]
            secret.hint = labels[if (useKey.isChecked) "ssh.passphrase" else "ssh.password"]
            secret.visibility = if (editing) View.GONE else View.VISIBLE
            remember.text =
                labels[if (useKey.isChecked) "ssh.rememberPassphrase" else "ssh.rememberPassword"]
            remember.visibility = secret.visibility
        }
        useKey.setOnCheckedChangeListener { _, _ ->
            secret.text.clear()
            refresh()
        }
        val dialog =
            AlertDialog.Builder(activity)
                .setTitle(labels["ssh.title"])
                .setView(ScrollView(activity).apply { addView(body) })
                .setPositiveButton(labels[if (editing) "common.save" else "ssh.connect"], null)
                .setNegativeButton(labels["common.cancel"], null)
                .create()
        fileButton.setOnClickListener {
            onKey = { result ->
                if (dialog.isShowing) {
                    if (result == null) error.text = labels["ssh.keyReadFailed"]
                    else {
                        key = result
                        error.text = ""
                        refresh()
                    }
                }
            }
            picker.launch(arrayOf("*/*"))
        }
        dialog.setOnShowListener {
            dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener {
                val result = runCatching {
                    val next =
                        SshTarget.parse(
                            host.text.toString(),
                            port.text.toString().toInt(),
                            user.text.toString(),
                            executable.text.toString(),
                        )
                    val name = label.text.toString().trim()
                    require(name.length <= 60 && name.none(Char::isISOControl))
                    val saved =
                        profile
                            ?: profiles.entries().firstOrNull {
                                SshProfiles.sameAccount(it.target, next)
                            }
                    val entry =
                        saved?.copy(target = next, label = name, privateKey = useKey.isChecked)
                            ?: SshProfiles.newProfile(next, name, useKey.isChecked)
                    if (editing) profiles.save(entry, checkNotNull(profile))
                    else connect(entry, secret.text.toString(), key, remember.isChecked)
                }
                if (result.isSuccess) dialog.dismiss()
                else error.text = labels["ssh.invalidSettings"]
            }
        }
        refresh()
        dialog.show()
    }
}
