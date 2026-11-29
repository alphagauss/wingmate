package dev.wingmate.mobile.remote

import android.content.Intent
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.appcompat.app.AlertDialog
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.ssh.ConfirmSshHost
import dev.wingmate.mobile.ssh.GatewayConnection
import dev.wingmate.mobile.ssh.MissingWingmate
import dev.wingmate.mobile.ssh.SshCancellation
import dev.wingmate.mobile.ssh.SshHostChanged
import dev.wingmate.mobile.ssh.SshLoginFailed
import dev.wingmate.mobile.ssh.SshPairRequired
import dev.wingmate.mobile.ssh.SshSession
import dev.wingmate.mobile.ssh.WingmateHostChanged
import dev.wingmate.mobile.web.WorkbenchActivity
import dev.wingmate.mobile.web.supportsWorkbenchWebView

internal class SshConnectFlow(
    private val activity: ComponentActivity,
    private val store: () -> ConnectionStore,
    private val onBegin: () -> Unit,
) {
    val profiles = SshProfiles(activity)
    private val labels = ConnectionStrings(activity)
    private val dialogs =
        SshDialogs(activity, profiles) { profile, password, key, remember ->
            start(Request(profile, password, key, remember))
        }
    private var active: Attempt? = null

    fun open() = dialogs.open()

    fun select(profile: SshProfile, auto: Boolean = false) {
        if (!profile.hasSecret) {
            if (!auto) dialogs.select(profile)
            return
        }
        start(Request(profile, automatic = auto))
    }

    fun cancel() {
        val attempt = active ?: return
        active = null
        attempt.cancel.cancel()
        attempt.dialog.dismiss()
    }

    private fun start(request: Request) {
        onBegin()
        cancel()
        if (
            !supportsWorkbenchWebView(
                WebViewCompat.getCurrentWebViewPackage(activity)?.versionName,
            ) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            notice("ssh.webView")
            return
        }
        val profile = request.profile
        val dialog =
            AlertDialog.Builder(activity)
                .setTitle(profile.name)
                .setMessage(labels["ssh.checking"])
                .setNegativeButton(labels["common.cancel"]) { _, _ -> cancel() }
                .create()
        dialog.setOnCancelListener { cancel() }
        val attempt = Attempt(SshCancellation(), dialog)
        active = attempt
        dialog.show()
        Thread {
            val result = runCatching { connect(request, attempt) }
            activity.runOnUiThread {
                if (active !== attempt || activity.isDestroyed || activity.isFinishing) {
                    result.getOrNull()?.let { connection -> Thread { connection.close() }.start() }
                    return@runOnUiThread
                }
                active = null
                dialog.dismiss()
                result.fold(::openWorkbench) { failure -> handleFailure(request, failure) }
            }
        }
            .start()
    }

    private fun connect(request: Request, attempt: Attempt): GatewayConnection {
        val profile = request.profile
        val credential =
            profiles.credential(profile, request.password, request.key) ?: throw MissingCredential()
        val trusted = profiles.fingerprint(profile.target) ?: request.fingerprint
        val cancellation = attempt.cancel
        stage(attempt, "ssh.login")
        val ssh = SshSession.connect(profile.target, credential, trusted, cancellation)
        var connection: GatewayConnection? = null
        try {
            stage(attempt, "ssh.gateway")
            val token = if (request.repair) null else profiles.token(profile)
            val next =
                GatewayConnection.prepare(
                    ssh,
                    profile.target,
                    credential,
                    profile.hostId,
                    token,
                    allowPairing = !request.automatic && (request.repair || profile.hostId == null),
                ) {
                    store().deviceProof(it).toString()
                }
            connection = next
            cancellation.check()
            val saved =
                profiles.record(
                    profile,
                    next.fingerprint,
                    next.identity.id,
                    next.token,
                    credential,
                    request.remember,
                )
            store()
                .rememberSsh(next.identity.id, next.identity.name.ifBlank { saved.name }, saved.id)
            cancellation.detach()
            return next
        } catch (failure: Exception) {
            if (connection != null) connection.close() else ssh.close()
            throw failure
        }
    }

    private fun openWorkbench(connection: GatewayConnection) {
        val id = SshWorkbenches.register(connection)
        activity.startActivity(
            Intent(activity, WorkbenchActivity::class.java).putExtra(SSH_WORKBENCH, id),
        )
        if (activity is WorkbenchActivity) activity.finish()
    }

    private fun handleFailure(request: Request, failure: Throwable) {
        if (request.automatic) {
            Toast.makeText(activity, labels["connection.savedUnavailable"], Toast.LENGTH_SHORT)
                .show()
            return
        }
        when (failure) {
            is ConfirmSshHost ->
                confirm(labels["ssh.verify"].format(failure.fingerprint), "ssh.trust") {
                    start(request.copy(fingerprint = failure.fingerprint))
                }
            is SshHostChanged ->
                message(labels["ssh.changed"].format(failure.expected, failure.actual))
            is WingmateHostChanged -> notice("ssh.hostChanged")
            is SshPairRequired ->
                confirm(labels["ssh.pairAgain"], "ssh.pair") {
                    start(request.copy(repair = true))
                }
            is SshLoginFailed,
            is MissingCredential ->
                confirm(labels["ssh.credentialsRequired"], "ssh.reenter") {
                    dialogs.form(request.profile)
                }
            is MissingWingmate -> notice("ssh.missing")
            else -> notice("connection.connectionFailed")
        }
    }

    private fun stage(attempt: Attempt, key: String) = activity.runOnUiThread {
        if (active === attempt) attempt.dialog.setMessage(labels[key])
    }

    private fun confirm(text: String, action: String, run: () -> Unit) {
        AlertDialog.Builder(activity)
            .setTitle(labels["ssh.title"])
            .setMessage(text)
            .setPositiveButton(labels[action]) { _, _ -> run() }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    private fun notice(key: String) = message(labels[key])

    private fun message(text: String) {
        AlertDialog.Builder(activity)
            .setTitle(labels["ssh.title"])
            .setMessage(text)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private data class Attempt(val cancel: SshCancellation, val dialog: AlertDialog)

    private class MissingCredential : Exception()

    private data class Request(
        val profile: SshProfile,
        val password: String? = null,
        val key: ByteArray? = null,
        val remember: Boolean = true,
        val automatic: Boolean = false,
        val fingerprint: String? = null,
        val repair: Boolean = false,
    )
}
