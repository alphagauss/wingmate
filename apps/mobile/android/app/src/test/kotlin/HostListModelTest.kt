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
    fun hostBackupRoutesPrioritizeSavedRoutesAndTransportOrder() {
        val active = "https://quick.example"
        val lanSaved = WebRoute("lan", "http://192.168.1.20:8746")
        val namedUnsaved = WebRoute("named", "https://named.example")
        val lanUnsaved = WebRoute("lan", "http://192.168.2.20:8746")
        val entry =
            SavedConnection(
                origin = active,
                hostId = "host-1",
                origins = listOf(active, lanSaved.origin),
                advertised = listOf(WebRoute("quick", active), namedUnsaved, lanUnsaved, lanSaved),
            )
        assertEquals(
            listOf(lanSaved, lanUnsaved, namedUnsaved),
            hostBackupRoutes(entry, active),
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
                        WebRoute("lan", active),
                        WebRoute("named", named),
                    ),
            )
        assertEquals(
            listOf(
                HostRouteOption("lan", active, saved = true, active = true),
                HostRouteOption("public", legacy, saved = true, active = false),
                HostRouteOption("named", named, saved = false, active = false),
                HostRouteOption("quick", quick, saved = false, active = false),
            ),
            hostWebRoutes(entry, active),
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
