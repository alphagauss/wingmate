package dev.wingmate.mobile

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Typeface
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.MutableLiveData
import com.google.zxing.BarcodeFormat
import com.journeyapps.barcodescanner.BarcodeEncoder
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.remote.formatShortPairingCode
import dev.wingmate.mobile.runtime.LocalRuntime
import dev.wingmate.mobile.runtime.LocalShare
import dev.wingmate.mobile.runtime.RuntimeStatus
import dev.wingmate.mobile.runtime.SharedStorage
import dev.wingmate.mobile.settings.LocalEngineSettings
import dev.wingmate.mobile.settings.SettingsUi
import dev.wingmate.mobile.theme.dp

internal fun localEngineSettings(
    activity: AppCompatActivity,
    open: (Uri) -> Unit,
): LocalEngineSettings? = EngineSettings(activity, open)

private class EngineSettings(
    private val activity: AppCompatActivity,
    private val open: (Uri) -> Unit,
) : LocalEngineSettings {
    private val labels = ConnectionStrings(activity)
    private val storageChanged = MutableLiveData(Unit)
    private val storagePermission =
        activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            result ->
            val granted = SharedStorage.hasPermission(activity)
            if (granted) LocalRuntime.start(activity) else statusBeforeStart = null
            storageChanged.value = Unit
            if (
                !granted &&
                    !activity.isFinishing &&
                    result.any { (permission, allowed) ->
                        !allowed && !activity.shouldShowRequestPermissionRationale(permission)
                    }
            ) {
                AlertDialog.Builder(activity)
                    .setMessage(labels["localAgent.storagePermissionHint"])
                    .setNegativeButton(labels["common.cancel"], null)
                    .setPositiveButton(labels["scan.openSettings"]) { _, _ ->
                        activity.startActivity(
                            Intent(
                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.fromParts("package", activity.packageName, null),
                            ),
                        )
                    }
                    .show()
            }
        }
    private val preferences =
        activity.getSharedPreferences("local_engine", AppCompatActivity.MODE_PRIVATE)
    private val status
        get() = requireNotNull(LocalRuntime.status.value)

    private val installed
        get() = LocalRuntime.isInstalled(activity)

    private var statusBeforeStart: RuntimeStatus? = null

    override val openWorkbench: (() -> Unit)?
        get() = if (status is RuntimeStatus.Ready) ::openCurrentWorkbench else null

    private val autoStartOnLaunch: Boolean
        get() = preferences.getBoolean("auto_start", false)

    override val shouldStartOnLaunch: Boolean
        get() = autoStartOnLaunch && installed && status != RuntimeStatus.Stopping

    override val launchPending: Boolean
        get() =
            status === statusBeforeStart ||
                status is RuntimeStatus.Installing ||
                status == RuntimeStatus.Starting

    override fun startOnLaunch() {
        val state = status
        if (state == RuntimeStatus.Stopped || state is RuntimeStatus.Failed) {
            statusBeforeStart = state
            startWithStorage()
        }
    }

    private fun startWithStorage() {
        if (SharedStorage.hasPermission(activity)) {
            LocalRuntime.start(activity)
        } else {
            storagePermission.launch(SharedStorage.missingPermissions(activity).toTypedArray())
        }
    }

    private fun openCurrentWorkbench() {
        val ready = status as? RuntimeStatus.Ready ?: return
        open(
            Uri.parse(ready.address)
                .buildUpon()
                .path("/")
                .appendQueryParameter("token", ready.token)
                .build(),
        )
    }

    override val summary: String
        get() =
            labels[
                when (status) {
                    RuntimeStatus.Stopped ->
                        if (installed) "localAgent.stopped" else "localAgent.notInstalled"
                    is RuntimeStatus.Installing -> "localAgent.installing"
                    RuntimeStatus.Starting -> "localAgent.starting"
                    is RuntimeStatus.Ready -> "localAgent.running"
                    RuntimeStatus.Stopping -> "localAgent.stopping"
                    is RuntimeStatus.Failed -> "localAgent.failed"
                }]

    override fun observe(changed: () -> Unit) {
        LocalRuntime.status.observe(activity) {
            if (it !== statusBeforeStart) statusBeforeStart = null
            changed()
        }
        storageChanged.observe(activity) { changed() }
        LocalShare.status.observe(activity) { changed() }
    }

    override fun render(ui: SettingsUi, body: LinearLayout) =
        with(ui) {
            body.section {
                val state = status
                val subtitle =
                    when (state) {
                        is RuntimeStatus.Failed -> state.reason
                        is RuntimeStatus.Installing ->
                            if (state.progress > 0) "${state.progress}%" else null
                        else -> null
                    }
                addView(
                    row(
                        summary,
                        subtitle = subtitle,
                        icon = R.drawable.ic_settings_engine,
                        maxSubtitleLines = Int.MAX_VALUE,
                    ),
                )
                if (state is RuntimeStatus.Installing) {
                    addView(
                        ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal)
                            .apply {
                                max = 100
                                isIndeterminate = state.progress == 0
                                progress = state.progress
                                if (state.progress > 0) contentDescription = "${state.progress}%"
                            },
                        LinearLayout.LayoutParams(-1, activity.dp(10)).apply {
                            setMargins(activity.dp(16), 0, activity.dp(16), activity.dp(12))
                        },
                    )
                }
                val controls =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.VERTICAL
                        setPadding(activity.dp(16), activity.dp(12), activity.dp(16), 0)
                    }
                when (state) {
                    RuntimeStatus.Stopped,
                    is RuntimeStatus.Failed -> {
                        val action =
                            when {
                                state is RuntimeStatus.Failed -> "localAgent.retry"
                                installed -> "localAgent.start"
                                else -> "localAgent.install"
                            }
                        controls.addView(
                            actionButton(
                                labels[action],
                                R.drawable.ic_settings_start,
                                primary = true,
                                action = ::startWithStorage,
                            ),
                            -1,
                            -2,
                        )
                    }
                    is RuntimeStatus.Ready -> {
                        controls.addView(
                            actionButton(
                                labels["localAgent.open"],
                                R.drawable.ic_settings_host,
                                primary = true,
                                action = ::openCurrentWorkbench,
                            ),
                            -1,
                            -2,
                        )
                        controls.addView(
                            LinearLayout(activity).apply {
                                val restart =
                                    actionButton(
                                        labels["localAgent.restart"],
                                        R.drawable.ic_refresh,
                                    ) {
                                        confirm("localAgent.restart") {
                                            LocalRuntime.restart(activity)
                                        }
                                    }
                                addView(
                                    restart,
                                    LinearLayout.LayoutParams(0, -2, 1f).apply {
                                        marginEnd = activity.dp(8)
                                    },
                                )
                                addView(stopButton(ui), LinearLayout.LayoutParams(0, -2, 1f))
                            },
                            LinearLayout.LayoutParams(-1, -2).apply { topMargin = activity.dp(8) },
                        )
                    }
                    RuntimeStatus.Starting -> controls.addView(stopButton(ui), -1, -2)
                    is RuntimeStatus.Installing,
                    RuntimeStatus.Stopping -> Unit
                }
                if (controls.childCount > 0) addView(controls, -1, -2)
            }
            if (status is RuntimeStatus.Ready) {
                val share = LocalShare.status.value ?: LocalShare.Status()
                body.section(labels["localAgent.lanShare"]) {
                    share.error?.let { addView(row(it, maxSubtitleLines = Int.MAX_VALUE)) }
                    if (share.ready) {
                        addView(
                            toggle(
                                labels["localAgent.lanShare"],
                                share.enabled,
                                LocalShare::setEnabled,
                            ),
                        )
                        share.endpoints.forEach { endpoint ->
                            addView(
                                row(
                                    endpointLabel(endpoint),
                                    subtitle = "http://${endpoint.address}",
                                ),
                            )
                        }
                        if (share.endpoints.isNotEmpty()) {
                            addView(
                                row(
                                    labels["localAgent.lanPair"],
                                    action = {
                                        LocalShare.pair { pairing ->
                                            showPairings(pairing, share.endpoints)
                                        }
                                    },
                                ),
                            )
                        }
                    }
                }
            }
            body.section {
                addView(
                    toggle(labels["localAgent.autoStart"], autoStartOnLaunch) {
                        preferences.edit().putBoolean("auto_start", it).apply()
                    },
                )
                val exempt =
                    activity
                        .getSystemService(PowerManager::class.java)
                        .isIgnoringBatteryOptimizations(activity.packageName)
                addView(
                    row(
                        labels["localAgent.background"],
                        value = labels[if (exempt) "settings.on" else "localAgent.needsSetup"],
                        action = ::background,
                    ),
                )
                addView(row(labels["localAgent.logs"], action = { logs(ui) }))
            }
            body.section(labels["localAgent.storage"]) {
                val granted = SharedStorage.hasPermission(activity)
                val locations =
                    listOf(
                        Triple(
                            "localAgent.workspaceShared",
                            SharedStorage.workspace,
                            SharedStorage.guestWorkspace,
                        ),
                        Triple(
                            "localAgent.dshData",
                            SharedStorage.dshHome,
                            SharedStorage.guestDshHome,
                        ),
                    )
                for ((title, path, guestPath) in locations) {
                    val availability =
                        when {
                            !granted -> labels["localAgent.storageUnavailable"]
                            !path.exists() -> labels["localAgent.storageNotCreated"]
                            !path.isDirectory || !path.canRead() || !path.canWrite() ->
                                labels["localAgent.storageUnavailable"]
                            else -> null
                        }
                    val subtitle =
                        listOfNotNull(
                                labels["localAgent.storagePhonePath"].format(path.absolutePath),
                                labels["localAgent.storageGuestPath"].format(guestPath),
                                availability,
                            )
                            .joinToString("\n")
                    addView(
                        row(labels[title], subtitle = subtitle, maxSubtitleLines = Int.MAX_VALUE),
                    )
                }
                addView(
                    text(labels["localAgent.dshDataSharedHint"], 13f).apply {
                        setPadding(
                            activity.dp(16),
                            activity.dp(8),
                            activity.dp(16),
                            activity.dp(12),
                        )
                    },
                )
            }
        }

    private fun endpointLabel(endpoint: LocalShare.Endpoint): String {
        val kind =
            when (endpoint.kind) {
                "wifi" -> "Wi-Fi"
                "ethernet" -> labels["localAgent.ethernet"]
                "vpn" -> "VPN"
                else -> ""
            }
        return listOf(kind, endpoint.name)
            .filter(String::isNotBlank)
            .distinct()
            .joinToString(" · ")
            .ifBlank { endpoint.address }
    }

    private fun showPairings(
        pairing: LocalShare.Pairing,
        endpoints: List<LocalShare.Endpoint>,
    ) {
        val links = pairing.links
        if (activity.isFinishing || activity.isDestroyed || links.isEmpty()) return
        if (links.size == 1) {
            showPairing(links.single(), pairing.code)
            return
        }
        val choices = links.map { link ->
            val address = Uri.parse(link).authority
            val endpoint = endpoints.find { it.address == address }
            listOfNotNull(endpoint?.let(::endpointLabel), address).distinct().joinToString(" · ")
        }
        AlertDialog.Builder(activity)
            .setTitle(labels["localAgent.lanPair"])
            .setItems(choices.toTypedArray()) { _, index ->
                showPairing(links[index], pairing.code)
            }
            .setNegativeButton(labels["common.cancel"], null)
            .show()
    }

    private fun showPairing(link: String, code: String?) {
        val container =
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER_HORIZONTAL
                setPadding(activity.dp(12), activity.dp(12), activity.dp(12), activity.dp(12))
                if (!code.isNullOrBlank()) {
                    addView(
                        TextView(activity).apply {
                            text =
                                labels["localAgent.pairingCode"].format(
                                    formatShortPairingCode(code),
                                )
                            textSize = 20f
                            typeface = Typeface.MONOSPACE
                            setTextIsSelectable(true)
                            gravity = Gravity.CENTER_HORIZONTAL
                            setPadding(0, 0, 0, activity.dp(10))
                        },
                    )
                }
                addView(
                    ImageView(activity).apply {
                        val size = activity.dp(240)
                        setImageBitmap(
                            BarcodeEncoder().encodeBitmap(link, BarcodeFormat.QR_CODE, size, size),
                        )
                        contentDescription = labels["localAgent.lanPair"]
                    },
                )
            }
        AlertDialog.Builder(activity)
            .setTitle(labels["localAgent.lanPair"])
            .setView(container)
            .setPositiveButton(labels["localAgent.copyLink"]) { _, _ ->
                activity
                    .getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText(labels["localAgent.lanPair"], link))
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun stopButton(ui: SettingsUi) =
        ui.actionButton(labels["localAgent.stop"], R.drawable.ic_settings_stop) {
            confirm("localAgent.stop") { LocalRuntime.stop(activity) }
        }

    private fun confirm(key: String, action: () -> Unit) {
        AlertDialog.Builder(activity)
            .setTitle(labels[key])
            .setMessage(labels["localAgent.stopConfirm"])
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels[key]) { _, _ -> action() }
            .show()
    }

    private fun background() {
        AlertDialog.Builder(activity)
            .setTitle(labels["localAgent.background"])
            .setMessage(labels["localAgent.backgroundHint"])
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["scan.openSettings"]) { _, _ ->
                activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
            .show()
    }

    private fun logs(ui: SettingsUi) {
        val content =
            ui.text(LocalRuntime.logs().ifBlank { labels["localAgent.noLogs"] }, 13f).apply {
                setPadding(activity.dp(20), activity.dp(10), activity.dp(20), activity.dp(10))
                setTextIsSelectable(true)
            }
        AlertDialog.Builder(activity)
            .setTitle(labels["localAgent.logs"])
            .setView(ScrollView(activity).apply { addView(content) })
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }
}
