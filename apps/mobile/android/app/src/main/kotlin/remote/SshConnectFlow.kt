package dev.wingmate.mobile.remote

import android.content.DialogInterface
import android.content.Intent
import android.text.format.Formatter
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.appcompat.app.AlertDialog
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.ssh.ConfirmSshHost
import dev.wingmate.mobile.ssh.GatewayConnection
import dev.wingmate.mobile.ssh.InstallStage
import dev.wingmate.mobile.ssh.LinuxReleaseOffer
import dev.wingmate.mobile.ssh.MissingWingmate
import dev.wingmate.mobile.ssh.ReleaseChanged
import dev.wingmate.mobile.ssh.RemoteInstall
import dev.wingmate.mobile.ssh.SshCancellation
import dev.wingmate.mobile.ssh.SshHostChanged
import dev.wingmate.mobile.ssh.SshLoginFailed
import dev.wingmate.mobile.ssh.SshPairRequired
import dev.wingmate.mobile.ssh.SshSession
import dev.wingmate.mobile.ssh.SshTarget
import dev.wingmate.mobile.ssh.UnsupportedInstallTarget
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
        if (!attempt.tryCancel()) return
        active = null
        attempt.dialog.dismiss()
    }

    private fun start(request: Request) {
        onBegin()
        cancel()
        if (active != null) return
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
                .setNegativeButton(labels["common.cancel"], null)
                .create()
        dialog.setOnCancelListener { cancel() }
        val attempt = Attempt(SshCancellation(), dialog)
        active = attempt
        dialog.show()
        dialog.getButton(DialogInterface.BUTTON_NEGATIVE).setOnClickListener { cancel() }
        Thread {
            val result = runCatching { connect(request, attempt) }
            activity.runOnUiThread {
                if (active !== attempt || activity.isDestroyed || activity.isFinishing) {
                    result.getOrNull()?.let { connection -> Thread { connection.close() }.start() }
                    return@runOnUiThread
                }
                active = null
                dialog.dismiss()
                result.fold({ openWorkbench(it, request.profile.id) }) { failure ->
                    val installed = attempt.installedTarget
                    val retry =
                        if (installed == null) request
                        else
                            request.copy(
                                profile = request.profile.copy(target = installed),
                                install = null,
                            )
                    handleFailure(retry, failure)
                }
            }
        }
            .start()
    }

    private fun connect(request: Request, attempt: Attempt): GatewayConnection {
        var profile = request.profile
        val credential =
            profiles.credential(profile, request.password, request.key) ?: throw MissingCredential()
        val trusted = profiles.fingerprint(profile.target) ?: request.fingerprint
        val cancellation = attempt.cancel
        stage(attempt, "ssh.login")
        val ssh = SshSession.connect(profile.target, credential, trusted, cancellation)
        var connection: GatewayConnection? = null
        try {
            request.install?.let { offer ->
                install(ssh, attempt, offer)
                val target = profile.target
                val installed = SshTarget.parse(target.host, target.port, target.username, null)
                attempt.installedTarget = installed
                profile = profile.copy(target = installed)
            }
            stage(attempt, "ssh.gateway")
            val token = if (request.repair) null else profiles.token(profile)
            val next =
                try {
                    GatewayConnection.prepare(
                        ssh,
                        profile.target,
                        credential,
                        profile.hostId,
                        token,
                        allowPairing = !request.automatic && (request.repair || !profile.paired),
                    ) {
                        store().deviceProof(it).toString()
                    }
                } catch (missing: MissingWingmate) {
                    if (request.automatic || request.install != null) throw missing
                    throw InstallAvailable(
                        RemoteInstall(ssh, activity.cacheDir, cancellation).offer(),
                    )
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

    private fun openWorkbench(connection: GatewayConnection, profileId: String) {
        val id = SshWorkbenches.register(connection, profileId)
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
            is UnsupportedInstallTarget -> notice("ssh.installUnsupported")
            is ReleaseChanged ->
                confirm(labels["ssh.releaseChanged"], "ssh.connect") {
                    start(request.copy(install = null))
                }
            is InstallAvailable ->
                confirm(
                    labels["ssh.installOffer"].format(
                        failure.offer.tag,
                        Formatter.formatShortFileSize(activity, failure.offer.size),
                        failure.offer.path,
                    ),
                    "ssh.install",
                ) {
                    start(request.copy(install = failure.offer))
                }
            else -> notice("connection.connectionFailed")
        }
    }

    private fun stage(attempt: Attempt, key: String) = activity.runOnUiThread {
        if (active === attempt) attempt.dialog.setMessage(labels[key])
    }

    private fun install(ssh: SshSession, attempt: Attempt, offer: LinuxReleaseOffer) {
        var lastUpdate = 0L
        var previousStage: InstallStage? = null
        RemoteInstall(ssh, activity.cacheDir, attempt.cancel)
            .install(
                offer,
                { stage, current, total ->
                    val now = System.nanoTime()
                    if (
                        previousStage != stage ||
                            current == total ||
                            now - lastUpdate >= 120_000_000
                    ) {
                        previousStage = stage
                        lastUpdate = now
                        progress(attempt, stage, current, total)
                    }
                },
                {
                    attempt.beginPublish()
                    publishing(attempt, true)
                },
                {
                    attempt.endPublish()
                    publishing(attempt, false)
                },
            )
    }

    private fun progress(attempt: Attempt, stage: InstallStage, current: Long, total: Long) =
        activity.runOnUiThread {
            if (active !== attempt) return@runOnUiThread
            val label =
                if (stage == InstallStage.DOWNLOAD) "ssh.downloading" else "ssh.transferring"
            attempt.dialog.setMessage(
                labels[label].format(
                    Formatter.formatShortFileSize(activity, current),
                    Formatter.formatShortFileSize(activity, total),
                ),
            )
        }

    private fun publishing(attempt: Attempt, active: Boolean) = activity.runOnUiThread {
        if (this.active !== attempt) return@runOnUiThread
        attempt.dialog.setCancelable(!active)
        attempt.dialog.getButton(DialogInterface.BUTTON_NEGATIVE).isEnabled = !active
        if (active) attempt.dialog.setMessage(labels["ssh.publishing"])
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

    private class Attempt(val cancel: SshCancellation, val dialog: AlertDialog) {
        private var publishing = false
        var installedTarget: SshTarget? = null

        @Synchronized
        fun beginPublish() {
            cancel.check()
            publishing = true
        }

        @Synchronized
        fun endPublish() {
            publishing = false
        }

        @Synchronized
        fun tryCancel(): Boolean {
            if (publishing) return false
            cancel.cancel()
            return true
        }
    }

    private class MissingCredential : Exception()

    private class InstallAvailable(val offer: LinuxReleaseOffer) : Exception()

    private data class Request(
        val profile: SshProfile,
        val password: String? = null,
        val key: ByteArray? = null,
        val remember: Boolean = true,
        val automatic: Boolean = false,
        val fingerprint: String? = null,
        val repair: Boolean = false,
        val install: LinuxReleaseOffer? = null,
    )
}
