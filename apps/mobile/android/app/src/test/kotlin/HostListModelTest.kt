package dev.wingmate.mobile.remote

import dev.wingmate.mobile.ssh.SshTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HostListModelTest {
    @Test
    fun orderedSavedHostsKeepsCurrentHostAndPlacesItFirst() {
        val current =
            SavedConnection(
                origin = "http://192.168.1.10:8746",
                hostId = "host-1",
                hostName = "Desk",
            )
        val other =
            SavedConnection(
                origin = "https://other.example",
                hostId = "host-2",
                hostName = "Office",
            )
        val orphan = SavedConnection(origin = "", hostId = "host-3", hostName = "Orphan")

        assertEquals(
            listOf(current),
            orderedSavedHosts(listOf(current), emptyMap()) { it.hostId == "host-1" },
        )
        assertEquals(
            listOf(current, other),
            orderedSavedHosts(listOf(other, orphan, current), emptyMap()) {
                it.hostId == "host-1"
            },
        )
    }

    @Test
    fun orderedSavedHostsRetainsSshOnlyHostWhenProfileMatches() {
        val target = SshTarget.parse("10.0.0.5", 22, "dev", null)
        val profile =
            SshProfile(
                id = "ssh-1",
                target = target,
                label = "Build box",
                privateKey = false,
                hostId = "host-ssh",
                hasSecret = true,
                paired = true,
            )
        val sshHost =
            SavedConnection(
                origin = "",
                hostId = "host-ssh",
                hostName = "Build box",
                origins = emptyList(),
                sshProfiles = listOf("ssh-1"),
                lastSsh = "ssh-1",
            )
        assertEquals(
            listOf(sshHost),
            orderedSavedHosts(listOf(sshHost), mapOf("ssh-1" to profile)) { false },
        )
        assertEquals(
            emptyList<SavedConnection>(),
            orderedSavedHosts(listOf(sshHost), emptyMap()) { false },
        )
    }

    @Test
    fun hostBackupRoutesFilterReachableAndPrioritizeTransportAndNicOrder() {
        val active = "https://quick.example"
        val lanSaved = WebRoute("lan", "http://192.168.1.20:8746", interfaceKind = "wifi")
        val namedUnsaved = WebRoute("named", "https://named.example")
        val lanVpn = WebRoute("lan", "http://100.64.1.2:8746", interfaceKind = "vpn")
        val lanWsl = WebRoute("lan", "http://172.21.224.1:8746", interfaceKind = "wsl")
        val entry =
            SavedConnection(
                origin = active,
                hostId = "host-1",
                origins = listOf(active, lanSaved.origin),
                advertised =
                    listOf(WebRoute("quick", active), namedUnsaved, lanWsl, lanVpn, lanSaved),
            )
        assertEquals(
            listOf(lanSaved, lanVpn, lanWsl, namedUnsaved),
            hostBackupRoutes(entry, active),
        )
        assertEquals(
            listOf(lanSaved, namedUnsaved),
            hostBackupRoutes(
                entry,
                active,
                reachable =
                    mapOf(
                        lanSaved.origin to true,
                        lanVpn.origin to false,
                        lanWsl.origin to false,
                        namedUnsaved.origin to true,
                    ),
            ),
        )
    }

    @Test
    fun hostWebRoutesCombineAdvertisedAndSavedWithoutDuplicates() {
        val active = "http://192.168.1.10:8746"
        val named = "https://named.example"
        val quick = "https://quick.example"
        val legacy = "https://legacy.example"
        val entry =
            SavedConnection(
                origin = active,
                hostId = "host-1",
                origins = listOf(active, legacy),
                advertised =
                    listOf(
                        WebRoute("quick", quick),
                        WebRoute("lan", active, interfaceKind = "wifi"),
                        WebRoute("named", named),
                    ),
            )
        assertEquals(
            listOf(
                HostRouteOption("lan", active, saved = true, active = true, interfaceKind = "wifi"),
                HostRouteOption("named", named, saved = false, active = false),
                HostRouteOption("public", legacy, saved = true, active = false),
                HostRouteOption("quick", quick, saved = false, active = false),
            ),
            hostWebRoutes(entry, active),
        )
        assertEquals(
            listOf(active, quick, named, legacy),
            hostWebRoutes(
                    entry,
                    active,
                    reachable =
                        mapOf(
                            active to true,
                            quick to true,
                            named to false,
                            legacy to false,
                        ),
                )
                .map { it.origin },
        )
    }

    @Test
    fun primaryHostEndpointSummarizesActiveAndInactiveHosts() {
        val target = SshTarget.parse("10.0.0.5", 22, "dev", null)
        val profile =
            SshProfile(
                id = "ssh-1",
                target = target,
                label = "Server",
                privateKey = false,
                hostId = "host-1",
                hasSecret = true,
                paired = true,
            )
        val lan = "http://192.168.1.10:8746"
        val quick = "https://quick.example"
        val entry =
            SavedConnection(
                origin = quick,
                hostId = "host-1",
                origins = listOf(quick, lan),
                sshProfiles = listOf("ssh-1"),
                lastSsh = "ssh-1",
                advertised = listOf(WebRoute("lan", lan), WebRoute("quick", quick)),
            )

        assertEquals(
            HostEndpointSummary("route.lan", "192.168.1.10:8746", 3),
            primaryHostEndpoint(
                entry,
                listOf(profile),
                activeOrigin = lan,
                activeSshAddress = null,
            ),
        )
        assertEquals(
            HostEndpointSummary("ssh.badge", "dev@10.0.0.5:22", 3),
            primaryHostEndpoint(
                entry,
                listOf(profile),
                activeOrigin = null,
                activeSshAddress = "dev@10.0.0.5:22",
            ),
        )
        assertEquals(
            HostEndpointSummary("ssh.badge", "dev@10.0.0.5:22", 3),
            primaryHostEndpoint(
                entry,
                listOf(profile),
                activeOrigin = null,
                activeSshAddress = null,
            ),
        )
        assertEquals(
            HostEndpointSummary("route.lan", "192.168.1.10:8746", 3),
            primaryHostEndpoint(
                entry.copy(lastSsh = null),
                listOf(profile),
                activeOrigin = null,
                activeSshAddress = null,
            ),
        )
        assertEquals(
            HostEndpointSummary("route.quick", "quick.example", 2),
            primaryHostEndpoint(
                entry.copy(lastSsh = null),
                listOf(profile),
                activeOrigin = null,
                activeSshAddress = null,
                reachable = mapOf(lan to false, quick to true),
            ),
        )
        assertNull(
            primaryHostEndpoint(
                SavedConnection("", hostId = "empty", origins = emptyList()),
                emptyList(),
                activeOrigin = null,
                activeSshAddress = null,
            ),
        )
    }
}
