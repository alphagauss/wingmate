package dev.wingmate.mobile.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * One foreground workbench. Network callbacks and the route stream only schedule targeted checks.
 */
internal class RouteMonitor(
    private val context: Context,
    private val store: ConnectionStore,
    val hostId: String,
    private val origin: String,
    private val ssh: Boolean,
    private var preferLanAfter: Long,
    private val changed: () -> Unit,
    private val propose: (WebRoute, () -> Boolean) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private var lastNetwork = manager.activeNetwork
    private var active = false
    private var denied = false
    private var busy = false
    @Volatile private var generation = 0
    private var checkFailure = false
    private var lastCheck = 0L
    private var queued = false
    private var keySynced = false
    private val check = Runnable {
        queued = false
        probe()
    }
    private val callback =
        object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = networkChanged()

            override fun onLost(network: Network) = networkChanged()

            override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) =
                networkChanged()

            private fun networkChanged() {
                main.post {
                    if (!active) return@post
                    val network = manager.activeNetwork
                    if (network != null && network != lastNetwork) {
                        lastNetwork = network
                        wakeLanCheck()
                    }
                    generation++
                    schedule(failure = true)
                }
            }
        }

    fun start() {
        if (active) return
        active = true
        if (!ssh) {
            manager.registerDefaultNetworkCallback(callback)
            schedule(failure = true)
        }
    }

    fun stop() {
        if (!active) return
        active = false
        generation++
        if (!ssh) manager.unregisterNetworkCallback(callback)
        main.removeCallbacks(check)
        queued = false
        checkFailure = false
    }

    fun event(message: JSONObject) {
        if (!active) return
        when (message.optString("event")) {
            "routes" -> {
                if (message.optString("hostId") != hostId) return
                val routes = message.optJSONArray("routes")?.let(::parseRoutes) ?: return
                denied = false
                val entry = store.entries().find { it.hostId == hostId } ?: return
                val hasKey = store.hasDeviceKey(hostId)
                if (!hasKey && !keySynced && !ssh) {
                    keySynced = true
                    Thread {
                        if (ensureDeviceKey(origin, hostId, store)) {
                            main.post {
                                if (active && !denied) {
                                    generation++
                                    changed()
                                    schedule()
                                }
                            }
                        }
                    }
                        .start()
                }
                if (entry.advertised != routes) {
                    if (entry.hasNewPairedLan(routes, hasKey)) wakeLanCheck()
                    store.updateRoutes(hostId, routes)
                    generation++
                    changed()
                }
                schedule()
            }
            "route-failure" -> schedule(failure = true)
            "routes-denied" -> deny()
        }
    }

    private fun deny() {
        denied = true
        generation++
        main.removeCallbacks(check)
        queued = false
        changed()
    }

    private fun wakeLanCheck() {
        preferLanAfter = 0
        lastCheck = 0
        main.removeCallbacks(check)
        queued = false
    }

    fun schedule(failure: Boolean = false) {
        if (!active || denied || ssh) return
        checkFailure = checkFailure || failure
        if (busy || queued) return
        queued = true
        main.removeCallbacks(check)
        main.postDelayed(check, maxOf(300L, lastCheck + 5000 - SystemClock.elapsedRealtime()))
    }

    private fun probe() {
        if (!active || denied || busy) return
        val entry = store.entries().find { it.hostId == hostId } ?: return
        val hasKey = store.hasDeviceKey(hostId)
        val lanAvailable = hasLanNetwork(context)
        val routes =
            entry.confirmedRoutes(hasKey).filter {
                it.origin != origin && (it.kind != "lan" || lanAvailable)
            }
        if (routes.isEmpty()) return
        val upgrade = origin.startsWith("https:") && routes.any { it.kind == "lan" }
        val verifyFailure = checkFailure
        checkFailure = false
        val now = SystemClock.elapsedRealtime()
        val upgradeNow = upgrade && now >= preferLanAfter
        if (!verifyFailure && !upgradeNow) {
            if (upgrade) main.postDelayed(check, preferLanAfter - now)
            return
        }
        busy = true
        lastCheck = now
        val ticket = generation
        Thread {
            val state = runCatching {
                gatewayState(context, origin, hostId)
            }
                .getOrDefault(GatewayState.DENIED)
            val eligible =
                if (state == GatewayState.DENIED) emptyList()
                else
                    routes.filter {
                        state == GatewayState.OFFLINE || (upgradeNow && it.kind == "lan")
                    }
            val candidate =
                if (eligible.isEmpty() || ticket != generation) null
                else
                    runCatching {
                        val workers = Executors.newFixedThreadPool(minOf(eligible.size, 4))
                        try {
                            val probed = eligible.map { route ->
                                route to
                                    workers.submit(
                                        Callable {
                                            if (ticket != generation) return@Callable null
                                            val timeout = if (route.kind == "lan") 600 else 2500
                                            inspectRoute(route.origin, hostId, timeout)
                                        },
                                    )
                            }
                            probed.firstNotNullOfOrNull { (route, future) ->
                                val host = future.get() ?: return@firstNotNullOfOrNull null
                                if (ticket == generation && ensureSession(host, store)) route
                                else null
                            }
                        } finally {
                            workers.shutdownNow()
                        }
                    }
                        .getOrNull()
            main.post {
                busy = false
                if (!active || denied) return@post
                if (ticket != generation || checkFailure) {
                    schedule()
                    return@post
                }
                if (state == GatewayState.DENIED) {
                    deny()
                    return@post
                }
                if (candidate != null)
                    propose(candidate) { active && !denied && ticket == generation }
                // A host LAN can recover without a client-side network change.
                if (upgrade)
                    main.postDelayed(
                        check,
                        if (upgradeNow) 120_000L
                        else (preferLanAfter - SystemClock.elapsedRealtime()).coerceAtLeast(0L),
                    )
            }
        }
            .start()
    }
}
