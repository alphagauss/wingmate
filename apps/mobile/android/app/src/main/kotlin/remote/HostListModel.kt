package dev.wingmate.mobile.remote

internal data class HostRouteOption(
    val kind: String,
    val origin: String,
    val saved: Boolean,
    val active: Boolean,
)

internal data class HostEndpointSummary(
    val transportKey: String,
    val address: String,
    val routeCount: Int,
)

internal fun orderedSavedHosts(
    entries: List<SavedConnection>,
    sshProfiles: Map<String, SshProfile>,
    isCurrent: (SavedConnection) -> Boolean,
): List<SavedConnection> {
    val visible = entries.filter { entry ->
        isCurrent(entry) ||
            entry.origins.isNotEmpty() ||
            matchingSshRoutes(entry, sshProfiles).isNotEmpty()
    }
    val (active, others) = visible.partition(isCurrent)
    return active + others
}

internal fun matchingSshRoutes(
    entry: SavedConnection,
    sshProfiles: Map<String, SshProfile>,
): List<SshProfile> =
    entry.sshProfiles.mapNotNull(sshProfiles::get).filter { it.hostId == entry.hostId }

internal fun hostRouteKind(entry: SavedConnection, origin: String): String =
    entry.advertised?.find { it.origin == origin }?.kind
        ?: if (origin.startsWith("https://")) "public" else "lan"

internal fun hostBackupRoutes(entry: SavedConnection, activeOrigin: String?): List<WebRoute> =
    entry.advertised
        .orEmpty()
        .filter { it.origin != activeOrigin }
        .sortedWith(
            compareBy<WebRoute> { it.origin !in entry.origins }.thenBy { it.priority },
        )

internal fun hostWebRoutes(entry: SavedConnection, activeOrigin: String?): List<HostRouteOption> {
    val byOrigin = linkedMapOf<String, HostRouteOption>()
    for (route in entry.advertised.orEmpty()) {
        byOrigin[route.origin] =
            HostRouteOption(
                kind = route.kind,
                origin = route.origin,
                saved = route.origin in entry.origins,
                active = route.origin == activeOrigin,
            )
    }
    for (origin in entry.origins) {
        if (origin !in byOrigin) {
            byOrigin[origin] =
                HostRouteOption(
                    kind = hostRouteKind(entry, origin),
                    origin = origin,
                    saved = true,
                    active = origin == activeOrigin,
                )
        }
    }
    if (activeOrigin != null && activeOrigin.isNotBlank() && activeOrigin !in byOrigin) {
        byOrigin[activeOrigin] =
            HostRouteOption(
                kind = hostRouteKind(entry, activeOrigin),
                origin = activeOrigin,
                saved = activeOrigin in entry.origins,
                active = true,
            )
    }
    return byOrigin.values.sortedWith(
        compareByDescending<HostRouteOption> { it.active }
            .thenByDescending { it.saved }
            .thenBy { WebRoute(it.kind, it.origin).priority },
    )
}

internal fun primaryHostEndpoint(
    entry: SavedConnection,
    sshRoutes: List<SshProfile>,
    activeOrigin: String?,
    activeSshAddress: String?,
): HostEndpointSummary? {
    val webRoutes = hostWebRoutes(entry, activeOrigin)
    val totalRoutes = webRoutes.size + sshRoutes.size
    if (activeSshAddress != null) {
        return HostEndpointSummary("ssh.badge", activeSshAddress, maxOf(1, totalRoutes))
    }
    if (activeOrigin != null && activeOrigin.isNotBlank()) {
        return HostEndpointSummary(
            "route.${hostRouteKind(entry, activeOrigin)}",
            originAuthority(activeOrigin).ifBlank { activeOrigin },
            maxOf(1, totalRoutes),
        )
    }
    val preferredSsh =
        sshRoutes.firstOrNull { it.id == entry.lastSsh }
            ?: sshRoutes.firstOrNull().takeIf { entry.origins.isEmpty() }
    if (preferredSsh != null) {
        return HostEndpointSummary("ssh.badge", preferredSsh.target.address, totalRoutes)
    }
    val primaryWeb = entry.confirmedRoutes().firstOrNull()
    if (primaryWeb != null) {
        return HostEndpointSummary(
            "route.${primaryWeb.kind}",
            originAuthority(primaryWeb.origin).ifBlank { primaryWeb.origin },
            totalRoutes,
        )
    }
    val fallbackOrigin = entry.origins.firstOrNull()
    if (fallbackOrigin != null) {
        return HostEndpointSummary(
            "route.${hostRouteKind(entry, fallbackOrigin)}",
            originAuthority(fallbackOrigin).ifBlank { fallbackOrigin },
            totalRoutes,
        )
    }
    val fallbackSsh = sshRoutes.firstOrNull() ?: return null
    return HostEndpointSummary("ssh.badge", fallbackSsh.target.address, totalRoutes)
}
