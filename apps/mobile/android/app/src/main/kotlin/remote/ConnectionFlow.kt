package dev.wingmate.mobile.remote

import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.webkit.CookieManager
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.theme.ConnectionUi
import dev.wingmate.mobile.web.WorkbenchActivity

internal class ConnectionFlow(
    private val activity: ComponentActivity,
    private val onConnectionRequested: () -> Unit = {},
) {
    val store by lazy { ConnectionStore(activity) }
    val ssh =
        SshConnectFlow(activity, { store }) {
            onConnectionRequested()
            attempt++
        }
    private val labels by lazy { ConnectionStrings(activity) }
    private var scanningResult: ((String?) -> Unit)? = null
    private var attempt = 0
    private val scanner =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            val result = scanningResult
            scanningResult = null
            result?.invoke(
                if (it.resultCode == Activity.RESULT_OK) it.data?.getStringExtra("text") else null,
            )
        }

    fun scan(onNotice: (String?) -> Unit, manual: Boolean = false) {
        readPairingLink(manual) { link -> if (link != null) connect(link, onNotice) }
    }

    fun readPairingLink(manual: Boolean = false, onResult: (String?) -> Unit) {
        onConnectionRequested()
        cancelConnection()
        scanningResult = onResult
        scanner.launch(Intent(activity, ScannerActivity::class.java).putExtra("manual", manual))
    }

    fun cancelConnection() {
        attempt++
        ssh.cancel()
    }

    fun connect(raw: String, onNotice: (String?) -> Unit) {
        onConnectionRequested()
        val generation = ++attempt
        val debug = activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        val targets = ConnectionTarget.manualTargets(raw, debug)
        if (targets.isEmpty()) {
            onNotice(labels["scan.invalidAddress"])
            return
        }
        Thread {
            val history = store.entries()
            fun savedAt(origin: String) = history.firstOrNull { origin in it.origins }
            val resolved = targets.firstNotNullOfOrNull { target ->
                inspectRoute(
                    target.origin,
                    savedAt(target.origin)?.hostId,
                    if (targets.size == 1) 5000 else 650,
                )
            }
            val session = resolved != null && ensureSession(resolved, store)
            val code = targets.singleOrNull()?.inviteCode
            activity.runOnUiThread {
                if (!current(generation)) return@runOnUiThread
                when {
                    resolved == null ->
                        onNotice(
                            labels[
                                if (targets.any { savedAt(it.origin) != null })
                                    "connection.savedUnavailable"
                                else "connection.connectionFailed"],
                        )
                    session -> {
                        onNotice(null)
                        afterSession(resolved, null)
                    }
                    code != null -> login(resolved, code, onNotice, invite = true)
                    resolved.identity.password -> {
                        onNotice(null)
                        promptPassword(resolved)
                    }
                    resolved.isLan -> {
                        onNotice(null)
                        promptPairing(resolved, onNotice)
                    }
                    else -> onNotice(labels["connection.pairRequired"])
                }
            }
        }
            .start()
    }

    private fun promptPassword(host: DiscoveredHost) {
        val dialog =
            AlertDialog.Builder(activity)
                .setTitle(host.identity.name.ifBlank { originAuthority(host.origin) })
                .setNegativeButton(labels["common.cancel"]) { prompt, _ -> prompt.cancel() }
                .setOnCancelListener { attempt++ }
                .create()
        dialog.setView(
            lanPasswordView(activity, ConnectionUi(activity)) { password, showResult ->
                login(
                    host,
                    password,
                    { error ->
                        if (error == null) dialog.dismiss() else showResult(error)
                    },
                )
            },
        )
        dialog.show()
    }

    private fun promptPairing(host: DiscoveredHost, onNotice: (String?) -> Unit) {
        val dialog =
            AlertDialog.Builder(activity)
                .setTitle(host.identity.name.ifBlank { originAuthority(host.origin) })
                .setNegativeButton(labels["common.cancel"]) { prompt, _ -> prompt.cancel() }
                .setOnCancelListener { attempt++ }
                .create()
        dialog.setView(
            lanPairingView(
                activity,
                ConnectionUi(activity),
                submitCode = { code, showResult ->
                    login(
                        host,
                        code,
                        { error ->
                            if (error == null) dialog.dismiss() else showResult(error)
                        },
                        invite = true,
                    )
                },
                onScanQr = { _ ->
                    dialog.dismiss()
                    pairHost(host, manual = false, onError = onNotice)
                },
                onEnterLink = { _ ->
                    dialog.dismiss()
                    pairHost(host, manual = true, onError = onNotice)
                },
            ),
        )
        dialog.show()
    }

    fun select(host: DiscoveredHost, onResult: (String?, DiscoveredHost?) -> Unit) {
        select({ host }, onResult)
    }

    fun select(entry: SavedConnection, onResult: (String?, DiscoveredHost?) -> Unit) {
        select(
            { resolveSavedConnection(activity, entry, store) },
            onResult,
        )
    }

    fun selectRoute(
        origin: String,
        expected: String,
        backup: ((String?) -> Unit)? = null,
        onResult: (String?, DiscoveredHost?) -> Unit,
    ) =
        select(
            { inspectRoute(origin, expected) },
            onResult,
            backup,
        )

    fun pairRoute(host: DiscoveredHost, manual: Boolean, notice: (String?) -> Unit) =
        pairWithLink(host, manual, backup = notice, onError = notice)

    fun pairHost(host: DiscoveredHost, manual: Boolean, onError: (String?) -> Unit) =
        pairWithLink(host, manual, backup = null, onError = onError)

    private fun pairWithLink(
        host: DiscoveredHost,
        manual: Boolean,
        backup: ((String?) -> Unit)?,
        onError: (String?) -> Unit,
    ) =
        readPairingLink(manual) { raw ->
            if (raw != null) {
                val shortCode = if (host.isLan) normalizeShortPairingCode(raw) else null
                if (shortCode != null) {
                    login(
                        host,
                        shortCode,
                        { if (it != null) onError(it) },
                        backup,
                        invite = true,
                    )
                    return@readPairingLink
                }
                val target = ConnectionTarget.parse(raw)
                val code = target?.inviteCode
                if (target?.origin == host.origin && code != null) {
                    login(host, code, { if (it != null) onError(it) }, backup, invite = true)
                } else onError(labels["connection.invalidRouteLink"])
            }
        }

    private fun select(
        resolve: () -> DiscoveredHost?,
        onResult: (String?, DiscoveredHost?) -> Unit,
        backup: ((String?) -> Unit)? = null,
    ) {
        onConnectionRequested()
        val generation = ++attempt
        Thread {
            val host = runCatching { resolve() }.getOrNull()
            val session = host != null && ensureSession(host, store)
            activity.runOnUiThread {
                if (!current(generation)) return@runOnUiThread
                when {
                    host == null -> onResult(labels["connection.connectionFailed"], null)
                    session -> afterSession(host, backup)
                    host.identity.password || host.isLan -> onResult(null, host)
                    else -> onResult(labels["connection.pairRequired"], host)
                }
            }
        }
            .start()
    }

    fun login(
        host: DiscoveredHost,
        password: String,
        onResult: (String?) -> Unit,
        backup: ((String?) -> Unit)? = null,
        invite: Boolean = false,
    ) {
        val generation = ++attempt
        Thread {
            val reply = runCatching {
                submitPairing(host, password, invite, store.deviceProof(host.identity.id))
            }
                .getOrNull()
            val cookie = reply?.cookie?.takeIf { hasSession(host, it) }
            val deviceKey = reply?.deviceKey
            activity.runOnUiThread {
                if (!current(generation)) return@runOnUiThread
                if (cookie != null) {
                    if (deviceKey != null) store.storeDeviceKey(host.identity.id, deviceKey)
                    val cookies = CookieManager.getInstance()
                    cookies.setCookie(host.origin, cookie) { stored ->
                        if (!current(generation)) return@setCookie
                        if (stored) {
                            cookies.flush()
                            onResult(null)
                            afterSession(host, backup)
                        } else onResult(labels["connection.connectionFailed"])
                    }
                } else
                    onResult(
                        labels[
                            when (reply?.status) {
                                204 -> "connection.savedUnavailable"
                                400,
                                401 ->
                                    when {
                                        invite && normalizeShortPairingCode(password) != null ->
                                            "connection.pairingCodeInvalid"
                                        invite -> "connection.pairRequired"
                                        else -> "connection.passwordIncorrect"
                                    }
                                404 -> "connection.pairRequired"
                                409 -> "connection.savedUnavailable"
                                429 -> "connection.passwordRateLimited"
                                else -> "connection.connectionFailed"
                            }],
                    )
            }
        }
            .start()
    }

    private fun afterSession(host: DiscoveredHost, backup: ((String?) -> Unit)?) {
        if (backup == null) {
            store.remember(host.origin, host.identity)
            activity.startActivity(
                Intent(activity, WorkbenchActivity::class.java)
                    .putExtra("link", "${host.origin}/")
                    .putExtra("hostId", host.identity.id),
            )
            if (activity is WorkbenchActivity) activity.finish()
        } else {
            store.rememberBackup(host.origin, host.identity.id)
            backup(null)
        }
    }

    private fun current(generation: Int) =
        generation == attempt && !activity.isFinishing && !activity.isDestroyed
}
