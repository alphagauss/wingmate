package dev.wingmate.mobile.web

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.snackbar.Snackbar
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.localEngineSettings
import dev.wingmate.mobile.remote.ConnectionFlow
import dev.wingmate.mobile.remote.DiscoveredHost
import dev.wingmate.mobile.remote.HostIdentity
import dev.wingmate.mobile.remote.RouteMonitor
import dev.wingmate.mobile.remote.SSH_WORKBENCH
import dev.wingmate.mobile.remote.SshWorkbench
import dev.wingmate.mobile.remote.SshWorkbenches
import dev.wingmate.mobile.remote.WebRoute
import dev.wingmate.mobile.remote.addManagementButton
import dev.wingmate.mobile.remote.confirmConnection
import dev.wingmate.mobile.remote.hasSession
import dev.wingmate.mobile.remote.inspectConnection
import dev.wingmate.mobile.settings.AppPreferences
import dev.wingmate.mobile.settings.AppSettings
import dev.wingmate.mobile.settings.LocalEngineSettings
import dev.wingmate.mobile.theme.ConnectionUi
import dev.wingmate.mobile.theme.applyWindowInsets
import java.util.UUID
import org.json.JSONObject

internal const val START_LOCAL_WORKBENCH = "startLocalWorkbench"
private const val MIN_WORKBENCH_WEBVIEW_MAJOR = 130

internal fun supportsWorkbenchWebView(versionName: String?): Boolean =
    (versionName?.substringBefore('.')?.toIntOrNull() ?: 0) >= MIN_WORKBENCH_WEBVIEW_MAJOR

class WorkbenchActivity : AppCompatActivity() {
    private val labels by lazy { ConnectionStrings(this) }
    private val preferences by lazy { AppPreferences(this) }
    private lateinit var webView: WebView
    private lateinit var bridge: WorkbenchBridge
    private lateinit var loading: WorkbenchLoading
    private lateinit var appSettings: AppSettings
    private var localEngine: LocalEngineSettings? = null
    private lateinit var activeOrigin: String
    private lateinit var workbench: FrameLayout
    private lateinit var root: FrameLayout
    private var loadFailed = false
    private var confirmingHost = false
    private var confirmedHost = false
    private var paused = true
    private var localToken: String? = null
    private var sshWorkbench: SshWorkbench? = null
    private var sshProfileName: String? = null
    private var routes: RouteMonitor? = null
    private var routeNotice: Snackbar? = null
    private var showedPage = false

    private data class RouteSwitch(val source: WorkbenchActivity, val checkpoint: String?)

    private companion object {
        val switches = mutableMapOf<String, RouteSwitch>()
    }

    private var outgoing: String? = null
    private var offerOnly: String? = null
    private val switchId
        get() = intent.getStringExtra("routeSwitch")

    private var verifiedRoute: HostIdentity? = null
    private var routePageFinished = false
    private val retryRestore = Runnable { restoreRoute() }
    private val switchTimeout = Runnable { if (switchId != null) finish() }
    private val notifications =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) {}
    private lateinit var connections: ConnectionFlow
    private var fileResult: ValueCallback<Array<Uri>>? = null
    private lateinit var filePicker: ActivityResultLauncher<Intent>

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        connections = ConnectionFlow(this)
        if (switchId != null && switches[switchId] == null) {
            finish()
            return
        }
        // Keep the activity result registration order when restoring the workbench.
        filePicker =
            registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
                fileResult?.onReceiveValue(
                    WebChromeClient.FileChooserParams.parseResult(it.resultCode, it.data),
                )
                fileResult = null
            }
        val sshId = intent.getStringExtra(SSH_WORKBENCH)
        if (sshId != null) {
            sshWorkbench = SshWorkbenches.get(sshId)
            if (
                sshWorkbench == null ||
                    !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
            ) {
                Toast.makeText(this, labels["connection.connectionFailed"], Toast.LENGTH_LONG)
                    .show()
                finish()
                return
            }
            sshProfileName = sshId
            SshWorkbenches.pruneProfiles(ProfileStore.getInstance())
        }
        localEngine =
            localEngineSettings(this) { link ->
                if (intent.getBooleanExtra(START_LOCAL_WORKBENCH, false)) {
                    intent.removeExtra(START_LOCAL_WORKBENCH)
                    intent.putExtra("link", link.toString())
                    showWorkbench(link.toString(), fromStartup = true)
                } else {
                    openLocalWorkbench(link)
                }
            }
        val provider = WebViewCompat.getCurrentWebViewPackage(this)
        if (
            !supportsWorkbenchWebView(provider?.versionName) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        ) {
            AlertDialog.Builder(this)
                .setMessage(
                    labels["connection.webViewUpdateRequired"].format(MIN_WORKBENCH_WEBVIEW_MAJOR),
                )
                .setPositiveButton(android.R.string.ok, null)
                .setOnDismissListener { finish() }
                .show()
            return
        }
        workbench = FrameLayout(this)
        root =
            FrameLayout(this).apply {
                setBackgroundColor(ConnectionUi(this@WorkbenchActivity).background)
                addView(workbench, FrameLayout.LayoutParams(-1, -1))
                applyWindowInsets()
            }
        loading = WorkbenchLoading(this, ::retry) { appSettings.open() }
        workbench.addView(loading, FrameLayout.LayoutParams(-1, -1))
        setContentView(root)
        if (switchId != null) {
            val publicRoute = intent.getStringExtra("link")?.startsWith("https://") == true
            root.postDelayed(switchTimeout, if (publicRoute) 90_000 else 20_000)
        }
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    when {
                        switchId != null -> finish()
                        !::appSettings.isInitialized -> finish()
                        appSettings.back() -> Unit
                        webView.canGoBack() -> webView.goBack()
                        else -> finish()
                    }
                }
            },
        )
        val link = sshWorkbench?.let { "${it.connection.origin}/" } ?: intent.getStringExtra("link")
        if (link != null) {
            showWorkbench(link)
        } else if (intent.getBooleanExtra(START_LOCAL_WORKBENCH, false)) {
            startLocalWorkbench()
        } else {
            finish()
        }
    }

    private fun startLocalWorkbench() {
        val engine = localEngine ?: return finish()
        engine.openWorkbench?.let { open ->
            open()
            return
        }
        if (!engine.shouldStartOnLaunch) return finish()
        loading.start(labels["localAgent.starting"])
        engine.startOnLaunch()
        engine.observe {
            if (!intent.getBooleanExtra(START_LOCAL_WORKBENCH, false) || isFinishing) return@observe
            val open = engine.openWorkbench
            if (open != null) {
                open()
            } else if (!engine.launchPending) {
                Toast.makeText(this, engine.summary, Toast.LENGTH_LONG).show()
                finish()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWorkbench(link: String, fromStartup: Boolean = false) {
        val origin = Uri.parse(link)
        activeOrigin = origin.workbenchOrigin() ?: return finish()
        val localCurrent = intent.getBooleanExtra("localAgent", false)
        if (localCurrent) localToken = origin.getQueryParameter("token")
        val ui = ConnectionUi(this)
        // Workbench events are scoped to the connected origin.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        webView =
            WebView(this).apply {
                sshProfileName?.let { WebViewCompat.setProfile(this, it) }
                setBackgroundColor(ui.background)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.allowFileAccess = false
                webViewClient = workbenchClient(origin)
                webChromeClient =
                    object : WebChromeClient() {
                        override fun onShowFileChooser(
                            view: WebView,
                            callback: ValueCallback<Array<Uri>>,
                            params: FileChooserParams,
                        ): Boolean {
                            fileResult?.onReceiveValue(null)
                            fileResult = callback
                            try {
                                filePicker.launch(params.createIntent())
                            } catch (_: ActivityNotFoundException) {
                                fileResult = null
                                callback.onReceiveValue(null)
                            }
                            return true
                        }
                    }
            }
        workbench.addView(webView, 0, FrameLayout.LayoutParams(-1, -1))

        root.removeView(workbench)
        appSettings =
            AppSettings(
                this,
                root,
                workbench,
                connections,
                activeOrigin,
                localCurrent,
                localEngine,
                sshWorkbench,
            )
        bridge =
            WorkbenchBridge(this, webView, activeOrigin, ::ready) { theme ->
                appSettings.applyTheme(theme)
                loading.applyTheme(theme)
            }
        root.addView(appSettings.view, FrameLayout.LayoutParams(-1, -1))
        workbench.addManagementButton(
            getSharedPreferences("connection", MODE_PRIVATE),
            appSettings::open,
        )
        if (fromStartup) loading.enter()
        val verifiedGateway = !localCurrent && intent.getStringExtra("hostId") != null
        val ssh = sshWorkbench
        if (ssh != null) {
            WebViewCompat.getProfile(webView).cookieManager.setCookie(
                activeOrigin,
                ssh.connection.cookie,
            ) { accepted ->
                if (isFinishing || isDestroyed) return@setCookie
                if (accepted) webView.loadUrl(link)
                else loading.error(labels["connection.connectionFailed"])
            }
        } else {
            webView.loadUrl(
                if (verifiedGateway && origin.query == null) "$activeOrigin/_wingmate/open"
                else link,
            )
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::appSettings.isInitialized) appSettings.onConfigurationChanged()
    }

    private fun retry() {
        (sshWorkbench?.let { "${it.connection.origin}/" } ?: intent.getStringExtra("link"))?.let(
            webView::loadUrl,
        )
    }

    private fun openLocalWorkbench(link: Uri) {
        appSettings.close()
        if (link.workbenchOrigin() == activeOrigin && intent.getBooleanExtra("localAgent", false)) {
            val token = link.getQueryParameter("token")
            if (localToken != token || loadFailed) {
                localToken = token
                intent.putExtra("link", link.toString())
                retry()
            }
            return
        }
        startActivity(
            Intent(this, WorkbenchActivity::class.java)
                .putExtra("link", link.toString())
                .putExtra("localAgent", true),
        )
        finish()
    }

    private fun ready() {
        if (loadFailed) return
        showedPage = true
        if (switchId != null) return
        startRoutes()
        loading.stop()
        if (paused) return
        applyNotificationFocus()
        if (
            preferences.taskNotifications &&
                Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                    PackageManager.PERMISSION_GRANTED
        ) {
            val preferences = getSharedPreferences("connection", MODE_PRIVATE)
            if (!preferences.getBoolean("notifications_requested", false)) {
                preferences.edit().putBoolean("notifications_requested", true).apply()
                notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun applyNotificationFocus() {
        val session = intent.getStringExtra("notificationSession") ?: return
        if (bridge.focus(session)) {
            intent.removeExtra("notificationSession")
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (switchId != null) return finish()
        val link = Uri.parse(intent.getStringExtra("link") ?: return)
        val next = link.workbenchOrigin() ?: return
        if (!::activeOrigin.isInitialized || next != activeOrigin) {
            startActivity(Intent(this, WorkbenchActivity::class.java).putExtras(intent))
            finish()
        } else {
            setIntent(intent)
            if (
                intent.getBooleanExtra("localAgent", false) &&
                    link.getQueryParameter("token") != null
            )
                retry()
            else applyNotificationFocus()
        }
    }

    private fun workbenchClient(origin: Uri) =
        object : WebViewClient() {
            private val pairingParameter =
                if (intent.getBooleanExtra("localAgent", false)) "token" else "auth"
            private var clearPairingHistory = origin.getQueryParameter(pairingParameter) != null
            private var authenticating = false

            private fun sameOrigin(uri: Uri): Boolean =
                uri.scheme == origin.scheme &&
                    uri.host == origin.host &&
                    uri.port == origin.port &&
                    uri.userInfo == null

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                if (!request.isForMainFrame) return false
                val destination = request.url
                if (sameOrigin(destination)) {
                    authenticating = false
                    return false
                }
                if (
                    destination.scheme == "https" &&
                        destination.userInfo == null &&
                        (authenticating ||
                            (request.isRedirect &&
                                destination.host.orEmpty().endsWith(".cloudflareaccess.com") &&
                                destination.path.orEmpty().startsWith("/cdn-cgi/access/login/")))
                ) {
                    authenticating = true
                    clearPairingHistory = true
                    loading.stop()
                    return false
                }
                if (destination.scheme in listOf("http", "https") && destination.userInfo == null) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, destination))
                    } catch (_: ActivityNotFoundException) {
                        Toast.makeText(
                                this@WorkbenchActivity,
                                labels["connection.connectionFailed"],
                                Toast.LENGTH_SHORT,
                            )
                            .show()
                    }
                }
                return true
            }

            override fun onPageStarted(
                view: WebView,
                url: String,
                favicon: android.graphics.Bitmap?,
            ) {
                val current = Uri.parse(url)
                if (!sameOrigin(current)) return
                if (
                    pairingParameter == "token" &&
                        current.path == "/" &&
                        current.getQueryParameter("token") != null
                ) {
                    clearPairingHistory = true
                }
                loadFailed = false
                routePageFinished = false
                bridge.started()
                // A staged page can verify its existing grant while DSH downloads and renders.
                if (
                    switchId?.let { switches[it]?.checkpoint } != null &&
                        current.path == "/" &&
                        current.query == null
                )
                    confirmRemoteHost()
                if (!loading.entering) loading.start()
            }

            override fun onPageFinished(view: WebView, url: String) {
                val current = Uri.parse(url)
                if (!sameOrigin(current)) return
                bridge.finished()
                if (
                    !intent.getBooleanExtra("localAgent", false) &&
                        current.path == "/" &&
                        current.query == null
                ) {
                    routePageFinished = true
                    confirmRemoteHost()
                    if (verifiedRoute != null) restoreRoute()
                }
                if (clearPairingHistory && current.getQueryParameter(pairingParameter) == null) {
                    view.clearHistory()
                    CookieManager.getInstance().flush()
                    clearPairingHistory = false
                    // The Intent is retained on Activity recreation; keep only the origin after
                    // pairing.
                    intent.putExtra("link", origin.buildUpon().clearQuery().build().toString())
                }
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) failed()
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                response: WebResourceResponse,
            ) {
                if (
                    request.isForMainFrame &&
                        response.statusCode >= 400 &&
                        response.statusCode != 401
                )
                    failed()
            }

            private fun failed() {
                loadFailed = true
                loading.error(labels["connection.connectionFailed"])
                routes?.schedule(failure = true)
            }
        }

    override fun onResume() {
        super.onResume()
        paused = false
        if (::bridge.isInitialized) {
            appSettings.refresh()
            applyNotificationFocus()
            startRoutes()
            if (switchId != null) restoreRoute()
        }
    }

    private fun confirmRemoteHost() {
        if (sshWorkbench != null || confirmingHost || confirmedHost) return
        confirmingHost = true
        val origin = activeOrigin
        val expected = intent.getStringExtra("hostId")
        val switching = switchId != null
        Thread {
            val identity =
                inspectConnection(origin)?.takeIf { expected == null || it.id == expected }
            val confirmed = identity?.takeIf {
                val host = DiscoveredHost(origin, it)
                runCatching {
                        if (switching) hasSession(host)
                        else confirmConnection(connections.store, host)
                    }
                    .getOrDefault(false)
            }
            runOnUiThread {
                confirmingHost = false
                if (isFinishing || isDestroyed || origin != activeOrigin || confirmed == null)
                    return@runOnUiThread
                confirmedHost = true
                if (switchId != null) {
                    verifiedRoute = confirmed
                    restoreRoute()
                } else {
                    connections.store.remember(origin, confirmed)
                    startRoutes()
                }
            }
        }
            .start()
    }

    override fun onPause() {
        paused = true
        if (switchId != null) finish()
        routes?.stop()
        if (::bridge.isInitialized) bridge.watchRoutes(null)
        routeNotice?.dismiss()
        super.onPause()
    }

    private fun startRoutes() {
        if (
            paused ||
                switchId != null ||
                !::bridge.isInitialized ||
                intent.getBooleanExtra("localAgent", false)
        )
            return
        val hostId =
            sshWorkbench?.connection?.identity?.id
                ?: intent.getStringExtra("hostId")
                ?: connections.store.entries().firstOrNull { activeOrigin in it.origins }?.hostId
                ?: return
        if (
            !confirmedHost &&
                sshWorkbench == null &&
                connections.store.entries().none {
                    it.hostId == hostId && activeOrigin in it.origins
                }
        )
            return
        val monitor =
            routes
                ?: RouteMonitor(
                        this,
                        connections.store,
                        hostId,
                        activeOrigin,
                        sshWorkbench != null,
                        intent.getLongExtra("preferLanAfter", 0L),
                        {
                            routeNotice?.dismiss()
                            appSettings.routesChanged()
                        },
                        ::proposeRoute,
                    )
                    .also { routes = it }
        monitor.start()
        bridge.watchRoutes(monitor.hostId)
    }

    internal fun routeEvent(message: JSONObject) = routes?.event(message)

    private fun restoreRoute() {
        val id = switchId ?: return
        val transfer = switches[id] ?: return finish()
        val identity = verifiedRoute ?: return
        if (!routePageFinished || paused || isFinishing || isDestroyed) return
        fun commit(original: String?) {
            if (paused || isFinishing || isDestroyed || switches[id] !== transfer) return
            val source = transfer.source
            if (
                original != transfer.checkpoint ||
                    source.isFinishing ||
                    source.isDestroyed ||
                    source.appSettings.showing
            )
                return finish()
            connections.store.remember(activeOrigin, identity)
            switches.remove(id)
            source.outgoing = null
            intent.removeExtra("routeSwitch")
            root.removeCallbacks(switchTimeout)
            source.finish()
            ready()
        }
        val key = transfer.checkpoint
        if (key == null) commit(null)
        else
            bridge.restore(key) { restored ->
                if (paused || isFinishing || isDestroyed || switches[id] !== transfer)
                    return@restore
                when (restored) {
                    WorkbenchBridge.Restore.READY -> transfer.source.bridge.checkpoint(::commit)
                    WorkbenchBridge.Restore.CONFIRM -> finish()
                    WorkbenchBridge.Restore.WAIT -> root.postDelayed(retryRestore, 300)
                }
            }
    }

    private fun proposeRoute(route: WebRoute, valid: () -> Boolean) {
        val hostId = routes?.hostId ?: return
        fun live() = valid() && !paused && !isFinishing && !isDestroyed
        if (!live() || appSettings.showing || outgoing != null) return
        fun open(key: String?) {
            if (!live()) return
            val id = UUID.randomUUID().toString()
            switches[id] = RouteSwitch(this, key)
            outgoing = id
            startActivity(
                Intent(this, WorkbenchActivity::class.java)
                    .putExtra("routeSwitch", id)
                    .putExtra("link", route.origin + "/")
                    .putExtra("hostId", hostId)
                    .putExtra("preferLanAfter", SystemClock.elapsedRealtime() + 30_000),
            )
        }
        fun offer() {
            routeNotice?.dismiss()
            routeNotice =
                Snackbar.make(
                        root,
                        labels["route.switchNotice"].format(labels["route." + route.kind]),
                        Snackbar.LENGTH_INDEFINITE,
                    )
                    .setAction(labels["route.switch"]) {
                        if (live())
                            connections.selectRoute(route.origin, hostId) { message, _ ->
                                Toast.makeText(
                                        this,
                                        message ?: labels["connection.pairRequired"],
                                        Toast.LENGTH_SHORT,
                                    )
                                    .show()
                            }
                    }
                    .also { it.show() }
        }
        if (offerOnly == route.origin) offer()
        else if (!showedPage && loadFailed) open(null)
        else
            bridge.checkpoint { key ->
                if (live() && !appSettings.showing) {
                    if (key != null && fileResult == null) open(key) else offer()
                }
            }
    }

    override fun onStop() {
        if (::webView.isInitialized) CookieManager.getInstance().flush()
        super.onStop()
    }

    override fun onDestroy() {
        if (::root.isInitialized) {
            root.removeCallbacks(switchTimeout)
            root.removeCallbacks(retryRestore)
        }
        outgoing?.let(switches::remove)
        switchId
            ?.let { switches.remove(it) }
            ?.source
            ?.let { source ->
                source.outgoing = null
                source.offerOnly = intent.getStringExtra("link")?.removeSuffix("/")
                source.routes?.schedule(failure = true)
            }
        connections.cancelConnection()
        fileResult?.onReceiveValue(null)
        val sshStorage =
            if (
                sshProfileName != null &&
                    !isChangingConfigurations &&
                    ::webView.isInitialized &&
                    WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)
            ) {
                WebViewCompat.getProfile(webView).webStorage
            } else null
        if (::webView.isInitialized) {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.destroy()
        }
        if (!isChangingConfigurations) {
            intent.getStringExtra(SSH_WORKBENCH)?.let(SshWorkbenches::release)
            sshProfileName?.let { name ->
                if (
                    runCatching { ProfileStore.getInstance().deleteProfile(name) }.isFailure &&
                        sshStorage != null
                ) {
                    // Some WebView versions keep loaded profiles until the process exits.
                    WebStorageCompat.deleteBrowsingData(sshStorage) {}
                }
            }
        }
        super.onDestroy()
    }
}

private fun Uri.workbenchOrigin(): String? =
    if ((scheme == "http" || scheme == "https") && !host.isNullOrEmpty() && userInfo == null) {
        "$scheme://$encodedAuthority"
    } else null
