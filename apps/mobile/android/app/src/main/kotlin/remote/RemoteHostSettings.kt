package dev.wingmate.mobile.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.transition.AutoTransition
import android.transition.TransitionManager
import android.view.View
import android.webkit.CookieManager
import android.widget.EditText
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import dev.wingmate.mobile.MainActivity
import dev.wingmate.mobile.OPEN_HOST_SELECTION
import dev.wingmate.mobile.R
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.settings.AppPreferences
import dev.wingmate.mobile.settings.SettingsUi
import dev.wingmate.mobile.theme.ConnectionUi
import dev.wingmate.mobile.theme.dp
import java.util.concurrent.Executors

internal class RemoteHostSettings(
    private val activity: AppCompatActivity,
    private val flow: ConnectionFlow,
    currentOrigin: String?,
    private val localCurrent: Boolean,
    private val hasLocalEngine: Boolean,
    private val ssh: SshWorkbench?,
    private val returnToWorkbench: () -> Unit,
) {
    private val current = currentOrigin.takeUnless { localCurrent || ssh != null }
    private val labels = ConnectionStrings(activity)
    private val preferences = AppPreferences(activity)
    private var content: LinearLayout? = null
    private var openLocal: (() -> Unit)? = null
    private lateinit var ui: SettingsUi
    private var health = emptyMap<String, Boolean>()
    private var notice: String? = null
    private var checking = false
    private var selected: String? = null
    private var openPassword: LinearLayout? = null
    private var sshProfiles = emptyMap<String, SshProfile>()

    val currentName: String?
        get() =
            if (localCurrent) labels["localAgent.workbench"]
            else if (ssh != null)
                flow.store.entries().firstOrNull(::isCurrent)?.label
                    ?: ssh.connection.identity.name.ifBlank { ssh.connection.target.address }
            else
                current?.let { origin ->
                    flow.store.entries().firstOrNull { origin in it.origins }?.label
                        ?: originAuthority(origin)
                }

    val currentMethod: String?
        get() =
            if (ssh != null) "SSH"
            else
                current?.let { origin ->
                    val route =
                        flow.store.entries().firstOrNull(::isCurrent)?.advertised?.find {
                            it.origin == origin
                        }
                    labels[
                        "route." +
                            (route?.kind ?: if (origin.startsWith("https://")) "public" else "lan")]
                }

    fun routesChanged() {
        if (selected == null) render()
    }

    private fun isCurrent(entry: SavedConnection): Boolean =
        if (ssh == null) current in entry.origins else ssh.connection.identity.id == entry.hostId

    private fun sshRoutes(entry: SavedConnection): List<SshProfile> =
        entry.sshProfiles.mapNotNull(sshProfiles::get).filter { it.hostId == entry.hostId }

    fun attach(ui: SettingsUi, parent: LinearLayout, openLocal: (() -> Unit)?) {
        stop()
        this.ui = ui
        this.openLocal = openLocal
        content =
            LinearLayout(activity)
                .apply { orientation = LinearLayout.VERTICAL }
                .also(parent::addView)
        render()
        refresh()
    }

    fun stop() {
        content = null
        if (selected != null) flow.cancelConnection()
        selected = null
        openPassword = null
        openLocal = null
    }

    private fun render() {
        val body = content ?: return
        val entries = flow.store.entries()
        sshProfiles = flow.ssh.profiles.entries().associateBy(SshProfile::id)
        val recent = entries.filter {
            !isCurrent(it) && (it.origins.isNotEmpty() || sshRoutes(it).isNotEmpty())
        }
        if (selected != null) flow.cancelConnection()
        selected = null
        openPassword = null
        body.removeAllViews()
        with(ui) {
            notice?.let { body.addView(text(it, 14f, danger)) }
            body.section(labels["connection.currentConnection"]) {
                if (current != null || ssh != null) {
                    val entry = entries.firstOrNull(::isCurrent)
                    addView(
                        hostRow(
                            entry
                                ?: SavedConnection(
                                    current.orEmpty(),
                                    hostId = ssh?.connection?.identity?.id.orEmpty(),
                                    hostName = currentName.orEmpty(),
                                    sshProfiles = listOfNotNull(ssh?.profileId),
                                ),
                        ),
                    )
                    if (entry != null) {
                        for (route in entry.advertised.orEmpty().filter { it.origin != current }) {
                            val saved = route.origin in entry.origins
                            addView(
                                row(
                                    labels["route." + route.kind],
                                    subtitle =
                                        if (saved) route.origin + " · " + labels["route.saved"]
                                        else route.origin,
                                    value = labels[if (saved) "route.switch" else "route.pair"],
                                    action = {
                                        chooseRoute(
                                            entry.hostId,
                                            route,
                                            saved,
                                        )
                                    },
                                ),
                            )
                        }
                    }
                } else {
                    addView(
                        row(
                            currentName ?: labels["connection.noConnection"],
                            subtitle = labels["connection.connected"].takeIf { localCurrent },
                            icon = R.drawable.ic_settings_engine.takeIf { localCurrent },
                            subtitleColor = success,
                            trailing = if (localCurrent) disconnectButton() else null,
                            action = returnToWorkbench.takeIf { localCurrent },
                        ),
                    )
                }
            }
            if (!localCurrent)
                openLocal?.let { open ->
                    body.section {
                        addView(
                            row(
                                labels["localAgent.workbench"],
                                value = labels["connection.available"],
                                icon = R.drawable.ic_settings_engine,
                                valueColor = success,
                                action = open,
                            ),
                        )
                    }
                }
            body.section(labels["connection.recentConnections"]) {
                recent.forEach { addView(hostRow(it)) }
                if (recent.isEmpty()) addView(row(labels["connection.noHistory"]))
                addView(
                    actionButton(
                        labels["connection.refreshConnections"],
                        R.drawable.ic_refresh,
                        action = ::refresh,
                    ),
                    LinearLayout.LayoutParams(-1, -2).apply {
                        setMargins(activity.dp(16), activity.dp(8), activity.dp(16), 0)
                    },
                )
            }
            body.section {
                addView(
                    row(
                        labels["scan.scanQr"],
                        icon = R.drawable.ic_scan,
                        action = { flow.scan(::showNotice) },
                    ),
                )
                addView(
                    row(
                        labels["scan.enterAddress"],
                        icon = R.drawable.ic_settings_host,
                        action = { flow.scan(::showNotice, manual = true) },
                    ),
                )
                addView(
                    row(
                        labels["ssh.title"],
                        icon = R.drawable.ic_settings_host,
                        action = flow.ssh::open,
                    ),
                )
            }
            body.section {
                val title =
                    if (hasLocalEngine) "settings.autoConnectLocalFirst" else "settings.autoConnect"
                addView(
                    toggle(labels[title], preferences.autoConnect) { preferences.autoConnect = it },
                )
            }
        }
    }

    private fun hostRow(entry: SavedConnection): View {
        val active = isCurrent(entry)
        val status = health[(if (active) current else entry.key)]
        val connected = active && status != false
        val state =
            labels[
                when {
                    connected -> "connection.connected"
                    status == true -> "connection.available"
                    status == false -> "connection.unavailable"
                    entry.origins.isEmpty() -> "ssh.title"
                    else -> "connection.checking"
                }]
        val wrapper = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val details = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val row =
            ui.row(
                    entry.label,
                    subtitle =
                        if (active) listOfNotNull(state, currentMethod).joinToString(" · ")
                        else null,
                    value = state.takeUnless { active },
                    icon = R.drawable.ic_settings_host,
                    valueColor = if (status == true) ui.success else ui.primaryText,
                    subtitleColor = if (connected) ui.success else ui.primaryText,
                    trailing = if (active) disconnectButton() else null,
                    action = if (active) returnToWorkbench else ({ select(entry, details) }),
                )
                .apply {
                    setOnLongClickListener {
                        edit(entry, details)
                        true
                    }
                    androidx.core.view.ViewCompat.setTooltipText(
                        this,
                        labels["connection.editHint"],
                    )
                }
        wrapper.addView(row)
        wrapper.addView(details)
        return wrapper
    }

    private fun select(entry: SavedConnection, details: LinearLayout, web: Boolean = false) {
        if (!web) {
            val routes = sshRoutes(entry)
            val ssh =
                routes.firstOrNull { it.id == entry.lastSsh }
                    ?: routes.firstOrNull().takeIf { entry.origins.isEmpty() }
            if (ssh != null) {
                selected = null
                openPassword?.removeAllViews()
                openPassword = null
                flow.ssh.select(ssh)
                return
            }
        }
        val list = content ?: return
        flow.cancelConnection()
        TransitionManager.beginDelayedTransition(list, AutoTransition().setDuration(180))
        openPassword?.removeAllViews()
        openPassword = null
        if (selected == entry.key) {
            selected = null
            return
        }
        selected = entry.key
        flow.select(entry) { message, host ->
            if (selected != entry.key || content !== list) return@select
            TransitionManager.beginDelayedTransition(list, AutoTransition().setDuration(180))
            openPassword = details
            if (message != null) details.addView(ui.text(message, 14f, ui.danger))
            else if (host != null) {
                if (host.identity.password) {
                    details.addView(
                        lanPasswordView(activity, ConnectionUi(activity, ui.dark)) {
                            password,
                            onError ->
                            flow.login(host, password, onError)
                        },
                    )
                } else if (host.isLan) {
                    details.addView(
                        lanPairingView(
                            activity,
                            ConnectionUi(activity, ui.dark),
                            submitCode = { code, onError ->
                                flow.login(host, code, onError, invite = true)
                            },
                            onScanQr = { showError -> flow.pairHost(host, false, showError) },
                            onEnterLink = { showError -> flow.pairHost(host, true, showError) },
                        ),
                    )
                }
            }
        }
    }

    private fun chooseRoute(hostId: String, route: WebRoute, saved: Boolean) {
        flow.selectRoute(route.origin, hostId, if (saved) null else ::showNotice) { message, host ->
            when {
                host == null -> showNotice(message)
                host.identity.password -> {
                    val dialog =
                        AlertDialog.Builder(activity)
                            .setTitle(labels["route." + route.kind])
                            .setNegativeButton(labels["common.cancel"], null)
                            .create()
                    dialog.setView(
                        lanPasswordView(activity, ConnectionUi(activity, ui.dark)) {
                            password,
                            onError ->
                            flow.login(
                                host,
                                password,
                                onError,
                                { error ->
                                    if (error == null) dialog.dismiss()
                                    showNotice(error)
                                },
                            )
                        },
                    )
                    dialog.show()
                }
                host.isLan -> {
                    val dialog =
                        AlertDialog.Builder(activity)
                            .setTitle(labels["route." + route.kind])
                            .setNegativeButton(labels["common.cancel"], null)
                            .create()
                    val onBackup: ((String?) -> Unit)? =
                        if (saved) null
                        else
                            { error ->
                                if (error == null) dialog.dismiss()
                                showNotice(error)
                            }
                    fun pair(manual: Boolean) {
                        dialog.dismiss()
                        if (saved) flow.pairHost(host, manual, ::showNotice)
                        else flow.pairRoute(host, manual, ::showNotice)
                    }
                    dialog.setView(
                        lanPairingView(
                            activity,
                            ConnectionUi(activity, ui.dark),
                            submitCode = { code, onError ->
                                flow.login(
                                    host,
                                    code,
                                    { error ->
                                        if (error == null && saved) dialog.dismiss()
                                        else onError(error)
                                    },
                                    onBackup,
                                    invite = true,
                                )
                            },
                            onScanQr = { _ -> pair(false) },
                            onEnterLink = { _ -> pair(true) },
                        ),
                    )
                    dialog.show()
                }
                else ->
                    AlertDialog.Builder(activity)
                        .setTitle(labels["route.pair"])
                        .setMessage(message)
                        .setPositiveButton(labels["scan.scanQr"]) { _, _ ->
                            flow.pairRoute(host, false, ::showNotice)
                        }
                        .setNeutralButton(labels["scan.enterAddress"]) { _, _ ->
                            flow.pairRoute(host, true, ::showNotice)
                        }
                        .setNegativeButton(labels["common.cancel"], null)
                        .show()
            }
        }
    }

    private fun disconnectButton() =
        ui.actionButton(labels["connection.disconnect"], action = ::disconnect).apply {
            insetTop = activity.dp(7)
            insetBottom = activity.dp(7)
            minWidth = 0
            minimumWidth = 0
            setPaddingRelative(activity.dp(10), activity.dp(8), activity.dp(10), activity.dp(8))
        }

    private fun showNotice(message: String?) {
        notice = message
        render()
    }

    private fun refresh() {
        if (checking) return
        if (
            selected == null &&
                sshProfiles != flow.ssh.profiles.entries().associateBy(SshProfile::id)
        )
            render()
        val entries =
            flow.store
                .entries()
                .filter { it.origins.isNotEmpty() }
                .associate { it.key to it.origins }
                .toMutableMap()
        if (current != null) entries[current] = listOf(current)
        if (entries.isEmpty()) return
        checking = true
        val workers = Executors.newFixedThreadPool(minOf(entries.size, 5))
        val results = entries.mapValues { (key, origins) ->
            workers.submit<Boolean> {
                val expected = key.takeUnless { it in origins }
                origins.any { origin ->
                    inspectConnection(origin)?.let { expected == null || it.id == expected } == true
                }
            }
        }
        workers.shutdown()
        Thread {
            val updated = results.mapValues { (_, result) -> result.get() }
            activity.runOnUiThread {
                checking = false
                if (current != null && health[current] == true && updated[current] == false) {
                    notice = labels["connection.hostOffline"]
                } else if (updated[current] == true && notice == labels["connection.hostOffline"]) {
                    notice = null
                }
                if (health != updated) {
                    health = updated
                    if (selected == null) render()
                }
            }
        }
            .start()
    }

    private fun edit(entry: SavedConnection, inset: LinearLayout) {
        val actions =
            buildList<Pair<String, () -> Unit>> {
                add(labels["connection.rename"] to { rename(entry) })
                add(labels["connection.delete"] to { delete(entry) })
                if (entry.hostId.isNotEmpty())
                    add(labels["connection.hostDetails"] to { details(entry) })
                val routes = sshRoutes(entry)
                if (routes.isNotEmpty() && entry.origins.isNotEmpty()) {
                    add(
                        labels["ssh.webRoute"] to
                            {
                                selected = null
                                select(entry, inset, web = true)
                            },
                    )
                }
                for (route in routes) add("SSH · ${route.name}" to { flow.ssh.select(route) })
            }
        AlertDialog.Builder(activity)
            .setTitle(entry.label)
            .setItems(actions.map { it.first }.toTypedArray()) { _, index ->
                actions[index].second()
            }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    private fun rename(entry: SavedConnection) {
        val input =
            EditText(activity).apply {
                setText(entry.label)
                setSelectAllOnFocus(true)
                setSingleLine()
                contentDescription = labels["connection.name"]
            }
        AlertDialog.Builder(activity)
            .setTitle(labels["connection.rename"])
            .setView(input)
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["common.save"]) { _, _ ->
                val name = input.text.toString().trim()
                if (name.isNotEmpty()) flow.store.rename(entry.key, name)
                render()
            }
            .show()
    }

    private fun details(entry: SavedConnection) {
        val id =
            entry.hostId.ifEmpty {
                return
            }
        AlertDialog.Builder(activity)
            .setTitle(entry.label)
            .setMessage(
                (listOf(id) + entry.origins + sshRoutes(entry).map { "SSH · ${it.target.address}" })
                    .joinToString("\n"),
            )
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["connection.copyHostId"]) { _, _ ->
                activity
                    .getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText("Wingmate", id))
            }
            .show()
    }

    private fun delete(entry: SavedConnection) {
        val active = isCurrent(entry)
        AlertDialog.Builder(activity)
            .setTitle(labels["connection.delete"])
            .setMessage(
                if (active) labels["connection.deleteCurrentConfirm"]
                else labels["connection.deleteConfirm"],
            )
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["connection.delete"]) { _, _ ->
                flow.store.forget(entry.key)
                val cookies = CookieManager.getInstance()
                for (origin in entry.origins) {
                    val secure = if (origin.startsWith("https:")) "; Secure" else ""
                    val name = sessionCookieName(origin)
                    cookies.setCookie(origin, "$name=; Path=/; Max-Age=0; HttpOnly$secure")
                }
                cookies.flush()
                if (active) activity.finish() else render()
            }
            .show()
    }

    private fun disconnect() {
        activity.startActivity(
            Intent(activity, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(OPEN_HOST_SELECTION, true),
        )
        activity.finish()
    }
}
