package dev.wingmate.mobile.remote

internal data class HostRouteOption(
    val kind: String,
    val origin: String,
    val saved: Boolean,
    val active: Boolean,
    val interfaceKind: String? = null,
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

internal fun hostBackupRoutes(
    entry: SavedConnection,
    activeOrigin: String?,
    reachable: Map<String, Boolean>? = null,
): List<WebRoute> =
    entry.advertised
        .orEmpty()
        .filter { route ->
            route.origin != activeOrigin && (reachable == null || reachable[route.origin] == true)
        }
        .sortedWith(
            compareBy<WebRoute> { it.priority }
                .thenBy { if (it.kind == "lan") it.interfacePriority else 0 }
                .thenBy { it.origin !in entry.origins },
        )

internal fun hostWebRoutes(
    entry: SavedConnection,
    activeOrigin: String?,
    reachable: Map<String, Boolean>? = null,
): List<HostRouteOption> {
    val byOrigin = linkedMapOf<String, HostRouteOption>()
    for (route in entry.advertised.orEmpty()) {
        byOrigin[route.origin] =
            HostRouteOption(
                kind = route.kind,
                origin = route.origin,
                saved = route.origin in entry.origins,
                active = route.origin == activeOrigin,
                interfaceKind = route.interfaceKind,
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
            .thenByDescending { option ->
                if (reachable == null) true else reachable[option.origin] == true
            }
            .thenBy { WebRoute(it.kind, it.origin, it.interfaceKind).priority }
            .thenBy {
                if (it.kind == "lan") {
                    WebRoute(it.kind, it.origin, it.interfaceKind).interfacePriority
                } else 0
            }
            .thenByDescending { it.saved },
    )
}

internal fun primaryHostEndpoint(
    entry: SavedConnection,
    sshRoutes: List<SshProfile>,
    activeOrigin: String?,
    activeSshAddress: String?,
    reachable: Map<String, Boolean>? = null,
): HostEndpointSummary? {
    val webRoutes = hostWebRoutes(entry, activeOrigin, reachable)
    val visibleWebCount =
        if (reachable != null) webRoutes.count { it.active || reachable[it.origin] == true }
        else webRoutes.size
    val totalRoutes = visibleWebCount + sshRoutes.size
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
        return HostEndpointSummary("ssh.badge", preferredSsh.target.address, maxOf(1, totalRoutes))
    }
    val primaryWeb =
        webRoutes.firstOrNull { reachable == null || reachable[it.origin] == true }
            ?: webRoutes.firstOrNull()
    if (primaryWeb != null) {
        return HostEndpointSummary(
            "route.${primaryWeb.kind}",
            originAuthority(primaryWeb.origin).ifBlank { primaryWeb.origin },
            maxOf(1, totalRoutes),
        )
    }
    val fallbackSsh = sshRoutes.firstOrNull() ?: return null
    return HostEndpointSummary("ssh.badge", fallbackSsh.target.address, maxOf(1, totalRoutes))
}
