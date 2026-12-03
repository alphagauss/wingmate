package dev.wingmate.mobile.network

import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import java.net.Inet4Address

data class LanAddress(
    val network: Network,
    val address: String,
    val prefix: Int,
    val name: String,
    val kind: String,
)

@Suppress("DEPRECATION") // The initial snapshot complements the ongoing network callback.
fun ConnectivityManager.lanAddresses(): List<LanAddress> = allNetworks.flatMap { network ->
    val capabilities = getNetworkCapabilities(network) ?: return@flatMap emptyList()
    val kind =
        when {
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> return@flatMap emptyList()
        }
    val properties = getLinkProperties(network) ?: return@flatMap emptyList()
    properties.linkAddresses.mapNotNull { link ->
        val ip = link.address as? Inet4Address ?: return@mapNotNull null
        if (
            ip.isLoopbackAddress ||
                ip.isLinkLocalAddress ||
                ip.isAnyLocalAddress ||
                ip.isMulticastAddress
        )
            return@mapNotNull null
        LanAddress(
            network,
            ip.hostAddress ?: return@mapNotNull null,
            link.prefixLength,
            properties.interfaceName.orEmpty(),
            kind,
        )
    }
}

fun lanNetworkRequest(): NetworkRequest =
    NetworkRequest.Builder()
        .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
        .addTransportType(NetworkCapabilities.TRANSPORT_VPN)
        .build()
