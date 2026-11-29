package dev.wingmate.mobile.settings

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.release.WingmateRelease
import dev.wingmate.mobile.settings.AppUpdates.State
import dev.wingmate.mobile.theme.dp
import java.util.Locale
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class AppUpdateFileProvider : FileProvider()

internal class AppUpdateSettings(private val activity: AppCompatActivity) {
    private val labels = ConnectionStrings(activity)
    private var waitingForPermission: State.Ready? = null

    fun attach(ui: SettingsUi, body: LinearLayout, active: () -> Boolean) {
        val status = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        status.addOnAttachStateChangeListener(
            object : View.OnAttachStateChangeListener {
                private var observation: Job? = null

                override fun onViewAttachedToWindow(view: View) {
                    observation =
                        activity.lifecycleScope.launch {
                            activity.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                                if (active()) {
                                    waitingForPermission?.let { update ->
                                        waitingForPermission = null
                                        if (canInstall()) install(update)
                                    }
                                }
                                AppUpdates.state.collect { state ->
                                    if (state is State.Ready && !state.hasDownload) {
                                        AppUpdates.recoverMissingDownload(state)
                                        return@collect
                                    }
                                    render(ui, status, state)
                                    if (
                                        state is State.Ready &&
                                            active() &&
                                            AppUpdates.consumePrompt(state.apk)
                                    ) {
                                        install(state)
                                    }
                                }
                            }
                        }
                }

                override fun onViewDetachedFromWindow(view: View) {
                    observation?.cancel()
                }
            },
        )
        body.addView(status)
    }

    private fun render(ui: SettingsUi, status: LinearLayout, state: State) =
        with(ui) {
            status.removeAllViews()
            val busy =
                state is State.Checking || state is State.Downloading || state is State.Verifying
            if (!busy) {
                status.addView(
                    row(labels["appUpdate.check"], action = { AppUpdates.check(activity) }),
                )
            }
            when (state) {
                State.Idle -> Unit
                State.Checking -> status.addView(row(labels["appUpdate.checking"]))
                State.Current -> status.addView(row(labels["appUpdate.current"]))
                State.Verifying -> status.addView(row(labels["appUpdate.verifying"]))
                is State.Unavailable -> {
                    status.addView(row(state.tag, subtitle = labels["appUpdate.unavailable"]))
                    status.addView(releaseNotes(ui, state.tag))
                }
                is State.Available -> {
                    val offer = state.offer
                    val details =
                        "${offer.tag} · ${mib(offer.asset.size)} MiB\n${labels["appUpdate.closeHint"]}"
                    status.addView(
                        row(
                            labels["appUpdate.download"],
                            subtitle = details,
                            maxSubtitleLines = 4,
                            action = { AppUpdates.download(activity, offer) },
                        ),
                    )
                    status.addView(releaseNotes(ui, offer.tag))
                }
                is State.Downloading -> {
                    val percent = (state.received * 100 / state.total).toInt()
                    val detail =
                        "${mib(state.received)} / ${mib(state.total)} MiB · $percent% · ${mib(state.bytesPerSecond)} MiB/s"
                    status.addView(row(labels["appUpdate.downloading"], subtitle = detail))
                    status.addView(
                        ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal)
                            .apply {
                                max = 100
                                progress = percent
                                contentDescription = detail
                            },
                        LinearLayout.LayoutParams(-1, -2).apply {
                            marginStart = activity.dp(16)
                            marginEnd = activity.dp(16)
                        },
                    )
                }
                is State.Ready -> {
                    status.addView(
                        row(
                            labels["appUpdate.install"],
                            subtitle = labels["appUpdate.installHint"],
                            maxSubtitleLines = 4,
                            action = { install(state) },
                        ),
                    )
                }
                is State.Failed -> status.addView(row(labels[state.label], maxSubtitleLines = 4))
            }
        }

    private fun releaseNotes(ui: SettingsUi, tag: String) =
        ui.row(
            labels["appUpdate.notes"],
            action = {
                open(Intent(Intent.ACTION_VIEW, Uri.parse(WingmateRelease.page(tag))))
            },
        )

    private fun install(update: State.Ready) {
        if (AppUpdates.state.value != update) return
        val apk = update.apk
        if (!update.hasDownload) {
            AppUpdates.recoverMissingDownload(update)
            notify("appUpdate.downloadAgain")
            return
        }
        if (!canInstall()) {
            if (
                open(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"),
                    ),
                )
            ) {
                waitingForPermission = update
                notify("appUpdate.permissionHint")
            }
            return
        }
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.app-updates", apk)
        open(
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
        )
    }

    private fun canInstall() =
        Build.VERSION.SDK_INT < 26 || activity.packageManager.canRequestPackageInstalls()

    private fun notify(label: String) =
        Toast.makeText(activity, labels[label], Toast.LENGTH_LONG).show()

    private fun open(intent: Intent): Boolean =
        try {
            activity.startActivity(intent)
            true
        } catch (_: RuntimeException) {
            notify("appUpdate.openFailed")
            false
        }

    private fun mib(bytes: Long) = String.format(Locale.getDefault(), "%.1f", bytes / 1048576.0)
}
