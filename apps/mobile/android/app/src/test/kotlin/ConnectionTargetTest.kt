package dev.wingmate.mobile.remote

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConnectionTargetTest {
    @Test
    fun revokedOrReassignedSessionsNeverTriggerFailover() {
        for (status in listOf(302, 401, 403, 409)) assertEquals(
            GatewayState.DENIED,
            classifySession(status, true),
        )
        assertEquals(GatewayState.DENIED, classifySession(204, false))
        assertEquals(GatewayState.READY, classifySession(204, true))
        assertEquals(GatewayState.OFFLINE, classifySession(503, false))
    }

    @Test
    fun readsOnlyKnownKindsAndCanonicalOriginsWithoutCredentials() {
        val routes =
            parseRoutes(
                JSONArray(
                    """[
            {"kind":"lan","origin":"http://192.168.3.7:8746"},
            {"kind":"lan","origin":"http://127.0.0.1:8746"},
            {"kind":"future","origin":"https://other.example"},
            {"kind":"named","origin":"https://example.com/?auth=secret"},
            {"kind":"quick","origin":"https://example.org"},
            {"kind":"named","origin":"https://example.org"}
        ]""",
                ),
            )
        assertEquals(
            listOf(
                WebRoute("lan", "http://192.168.3.7:8746"),
                WebRoute("quick", "https://example.org"),
            ),
            routes,
        )
    }

    @Test
    fun newlyAnnouncedPairedLanWakesTheReturnCheck() {
        val lan = WebRoute("lan", "http://192.168.1.7:8746")
        val quick = WebRoute("quick", "https://quick.example")
        val saved = SavedConnection(quick.origin, origins = listOf(quick.origin, lan.origin))
        val routes = listOf(lan, quick)
        assertEquals(false, saved.hasNewPairedLan(routes))
        assertEquals(true, saved.copy(advertised = listOf(quick)).hasNewPairedLan(routes))
        assertEquals(false, saved.copy(advertised = routes.reversed()).hasNewPairedLan(routes))
        assertEquals(
            false,
            saved
                .copy(origins = listOf(quick.origin), advertised = listOf(quick))
                .hasNewPairedLan(routes),
        )
    }

    @Test
    fun picksConfirmedAdvertisedRoutesInLanAndRecencyOrder() {
        val old = "https://retired.example"
        val recent = WebRoute("lan", "http://192.168.2.1:8746")
        val other = WebRoute("lan", "http://192.168.1.1:8746")
        val quick = WebRoute("quick", "https://quick.example")
        val unpaired = WebRoute("named", "https://new.example")
        val host =
            SavedConnection(
                quick.origin,
                hostId = "host",
                origins = listOf(quick.origin, recent.origin, other.origin, old),
                advertised = listOf(quick, other, unpaired, recent),
            )
        assertEquals(listOf(recent, other, quick), host.confirmedRoutes())
        assertEquals(emptyList<WebRoute>(), host.copy(advertised = emptyList()).confirmedRoutes())
        assertEquals(
            listOf(recent.origin, other.origin, quick.origin, old),
            host.copy(advertised = null).confirmedRoutes().map { it.origin },
        )
        val reconnected =
            rememberConnection(listOf(host), other.origin, HostIdentity("host", false, "host"))
                .single()
        assertEquals(other, reconnected.confirmedRoutes().first())
        assertEquals(host.advertised, reconnected.advertised)
    }

    @Test
    fun upgradesALegacySshEntryWhenHostIdentityBecomesAvailable() {
        val address = "https://host.example"
        val web = listOf(SavedConnection(address, hostId = "host"))
        val first = rememberSshConnection(web, null, "Old gateway", "profile")
        assertEquals("ssh:profile", first.first().key)
        val updated = rememberSshConnection(first, "host", "New gateway", "profile").single()
        assertEquals("host", updated.key)
        assertEquals(listOf(address), updated.origins)
        assertEquals("profile", updated.lastSsh)
    }

    @Test
    fun groupsSshAndWebWithoutSavingTheRelayAddress() {
        val address = "https://host.example"
        val fromSsh = rememberSshConnection(emptyList(), "host", "SSH host", "profile")
        assertEquals(emptyList<String>(), fromSsh.single().origins)
        val withWeb = rememberConnection(fromSsh, address, HostIdentity("Web host", false, "host"))
        assertEquals(listOf(address), withWeb.single().origins)
        assertEquals(listOf("profile"), withWeb.single().sshProfiles)
        assertNull(withWeb.single().lastSsh)
        val rebuilt = rememberSshConnection(withWeb, "host", "SSH host", "profile")
        assertEquals("profile", rebuilt.single().lastSsh)
        assertEquals(listOf(address), rebuilt.single().origins)
    }

    @Test
    fun reassignedAddressBelongsOnlyToItsNewHost() {
        val lan = "http://192.168.1.8:8746"
        val oldPublic = "https://old.example.org"
        val newPublic = "https://new.example.org"
        val history =
            listOf(
                SavedConnection(lan, "旧备注", "old", "旧主机", listOf(lan, oldPublic)),
                SavedConnection(newPublic, "新备注", "new", "新主机"),
            )
        assertEquals(
            listOf(
                SavedConnection(lan, "新备注", "new", "新主机", listOf(lan, newPublic)),
                SavedConnection(oldPublic, "旧备注", "old", "旧主机"),
            ),
            rememberConnection(history, lan, HostIdentity("新主机", true, "new")),
        )
    }

    @Test
    fun scansThePrimaryAndBackupPortsForEachHost() {
        val release = lanCandidates("192.168.1.8", debug = false).toList()
        assertEquals(
            listOf(
                "http://192.168.1.1:8746",
                "http://192.168.1.1:8747",
                "http://192.168.1.1:8748",
                "http://192.168.1.2:8746",
            ),
            release.take(4),
        )
        assertEquals(3 * 253, release.size)
        assertEquals(false, release.any { it.startsWith("http://192.168.1.8:") })
        assertEquals("http://192.168.1.254:8749", lanCandidates("192.168.1.8", debug = true).last())
    }

    @Test
    fun identifiesGatewayCookiesByTransportAndPort() {
        assertEquals("wingmate_share_8747", sessionCookieName("http://192.168.1.8:8747"))
        assertEquals("wingmate_share_80", sessionCookieName("http://192.168.1.8"))
        assertEquals("wingmate_public", sessionCookieName("https://example.org"))
    }

    @Test
    fun acceptsGatewayLinksAndManualAddresses() {
        val lan = "http://192.168.1.8:3210"
        val tunnel = "https://wingmate-test.trycloudflare.com"
        val link = "$lan/?auth=keep%2Bthis"
        assertEquals(ConnectionTarget(lan, link), ConnectionTarget.parse("""{"url":"$link"}"""))
        assertEquals(link, ConnectionTarget.parse("192.168.1.8:3210/?auth=keep%2Bthis")?.link)
        assertEquals(
            "$tunnel/?auth=code",
            ConnectionTarget.parse(" ${tunnel.uppercase()}:443/?auth=code ")?.link,
        )
        assertEquals(
            "$tunnel/",
            ConnectionTarget.parse(tunnel.removePrefix("https://"), manual = true)?.link,
        )
    }

    @Test
    fun rejectsLinksOutsideTheGatewayProtocol() {
        for (link in
            listOf(
                "javascript:alert(1)",
                "file:///sdcard/a.html",
                "http://example.com",
                "https://192.168.1.8/",
                "http://[::1]/",
                "http://192.168.1.8:65536/",
                "http://192.168.1.8/elsewhere?auth=code",
                "https://example.com//",
                "https://example.com/?token=code",
                "https://example.com/?auth=",
                "https://example.com/?auth=abc&auth=xyz",
                "https://example.com/?auth=abc#other",
                "https://user:pass@example.com/",
                """{"url":null}""",
            )) assertNull(link, ConnectionTarget.parse(link, manual = true))
    }
}
