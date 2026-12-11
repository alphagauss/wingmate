package dev.wingmate.mobile.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.URI
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import org.json.JSONArray

internal data class WebRoute(
    val kind: String,
    val origin: String,
    val interfaceKind: String? = null,
    val interfaceName: String? = null,
) {
    val priority: Int
        get() =
            when (kind) {
                "lan" -> 0
                "named" -> 1
                else -> 2
            }

    val interfacePriority: Int
        get() =
            when (interfaceKind) {
                "wifi",
                "ethernet" -> 0
                "bridge",
                "bond",
                "vlan" -> 1
                null,
                "unknown" -> 2
                "vpn" -> 3
                else -> 4
            }
}

internal fun parseRoutes(array: JSONArray): List<WebRoute> = buildList {
    for (index in 0 until minOf(32, array.length())) {
        val row = array.optJSONObject(index) ?: continue
        val origin = row.optString("origin")
        if (ConnectionTarget.parse(origin)?.origin != origin) continue
        val kind = row.optString("kind")
        val valid =
            when (kind) {
                "lan" -> origin.startsWith("http://") && privateIpv4(URI(origin).host)
                "quick",
                "named" -> origin.startsWith("https://")
                else -> false
            }
        val interfaceKind = row.optString("interface_kind").ifBlank { null }
        val interfaceName = row.optString("interface_name").ifBlank { null }
        if (valid && none { it.origin == origin }) {
            add(WebRoute(kind, origin, interfaceKind, interfaceName))
        }
    }
}

internal fun SavedConnection.confirmedRoutes(hasDeviceKey: Boolean = false): List<WebRoute> {
    val routes =
        if (advertised != null) {
            if (hasDeviceKey) advertised
            else origins.mapNotNull { origin -> advertised.find { it.origin == origin } }
        } else {
            origins.map { origin ->
                WebRoute(if (origin.startsWith("http://")) "lan" else "public", origin)
            }
        }
    return routes.sortedWith(
        compareBy<WebRoute> { it.priority }
            .thenBy { if (it.kind == "lan") it.interfacePriority else 0 }
            .thenBy {
                val index = origins.indexOf(it.origin)
                if (index >= 0) index else Int.MAX_VALUE
            },
    )
}

internal fun SavedConnection.hasNewPairedLan(
    routes: List<WebRoute>,
    hasDeviceKey: Boolean = false,
): Boolean =
    advertised != null &&
        routes.any { route ->
            route.kind == "lan" &&
                (hasDeviceKey || route.origin in origins) &&
                advertised.none { it.origin == route.origin }
        }

internal fun hasLanNetwork(context: Context): Boolean {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    val networks = buildList {
        manager.activeNetwork?.let(::add)
        @Suppress("DEPRECATION") manager.allNetworks.forEach { if (it !in this) add(it) }
    }
    return networks.any { network ->
        val caps = manager.getNetworkCapabilities(network) ?: return@any false
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }
}

internal fun probeHostRoutes(
    context: Context,
    entry: SavedConnection,
    activeOrigin: String? = null,
): Map<String, Boolean> {
    val webRoutes = hostWebRoutes(entry, activeOrigin)
    if (webRoutes.isEmpty()) return emptyMap()
    val lanAvailable = hasLanNetwork(context)
    val results = linkedMapOf<String, Boolean>()
    val toProbe = mutableListOf<HostRouteOption>()
    for (route in webRoutes) {
        if (route.origin.startsWith("http://") && !lanAvailable && route.origin != activeOrigin) {
            results[route.origin] = false
        } else {
            toProbe.add(route)
        }
    }
    if (toProbe.isEmpty()) return results
    val workers = Executors.newFixedThreadPool(minOf(toProbe.size, 6))
    try {
        val futures = toProbe.associate { route ->
            route.origin to
                workers.submit(
                    Callable {
                        val timeout = if (route.origin.startsWith("http://")) 600 else 2500
                        inspectRoute(route.origin, entry.hostId.ifBlank { null }, timeout) != null
                    },
                )
        }
        for ((origin, future) in futures) {
            results[origin] = runCatching { future.get() }.getOrDefault(false)
        }
    } finally {
        workers.shutdownNow()
    }
    return results
}
