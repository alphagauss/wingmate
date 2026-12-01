package dev.wingmate.mobile.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.InetAddress
import java.net.URI
import org.json.JSONArray

internal data class WebRoute(val kind: String, val origin: String) {
    val priority: Int
        get() =
            when (kind) {
                "lan" -> 0
                "named" -> 1
                else -> 2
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
        if (valid && none { it.origin == origin }) add(WebRoute(kind, origin))
    }
}

internal fun SavedConnection.confirmedRoutes(): List<WebRoute> =
    origins
        .mapNotNull { origin ->
            if (advertised != null) advertised.find { it.origin == origin }
            else WebRoute(if (origin.startsWith("http://")) "lan" else "public", origin)
        }
        .sortedBy { it.priority }

internal fun SavedConnection.hasNewPairedLan(routes: List<WebRoute>): Boolean =
    advertised != null &&
        routes.any { it.kind == "lan" && it.origin in origins && it !in advertised }

internal fun hasLanRoute(context: Context, origin: String): Boolean {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    val network = manager.activeNetwork ?: return false
    val caps = manager.getNetworkCapabilities(network) ?: return false
    if (
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    )
        return false
    val bytes =
        URI(origin).host.split('.').map {
            it.toIntOrNull()?.takeIf { it in 0..255 } ?: return false
        }
    if (bytes.size != 4) return false
    val ip = InetAddress.getByAddress(bytes.map { it.toByte() }.toByteArray())
    return manager.getLinkProperties(network)?.routes?.any {
        !it.isDefaultRoute && it.matches(ip)
    } == true
}
