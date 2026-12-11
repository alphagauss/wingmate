package dev.wingmate.mobile.remote

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
            {"kind":"lan","origin":"http://192.168.3.7:8746","interface_kind":"wifi","interface_name":"WLAN"},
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
                WebRoute("lan", "http://192.168.3.7:8746", "wifi", "WLAN"),
                WebRoute("quick", "https://example.org"),
            ),
            routes,
        )
    }

    @Test
    fun newlyAnnouncedPairedLanWakesTheReturnCheck() {
        val lan = WebRoute("lan", "http://192.168.1.7:8746")
        val quick = WebRoute("quick", "https://quick.example")
        val saved =
            SavedConnection(
                quick.origin,
                hostId = "host",
                origins = listOf(quick.origin, lan.origin),
            )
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
        assertEquals(
            listOf(recent, other, unpaired, quick),
            host.confirmedRoutes(hasDeviceKey = true),
        )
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
    fun scansThePrimaryPortAcrossHostsBeforeBackupPorts() {
        val release = lanCandidates("192.168.1.8", debug = false, prefix = 24).toList()
        assertEquals(
            listOf(
                "http://192.168.1.1:8746",
                "http://192.168.1.2:8746",
                "http://192.168.1.3:8746",
                "http://192.168.1.4:8746",
            ),
            release.take(4),
        )
        assertEquals("http://192.168.1.1:8747", release[253])
        assertEquals(3 * 253, release.size)
        assertEquals(false, release.any { it.startsWith("http://192.168.1.8:") })
        assertEquals(
            "http://192.168.1.254:8749",
            lanCandidates("192.168.1.8", debug = true, prefix = 24).last(),
        )
    }

    @Test
    fun scansAcrossOctetsWithinTheActualSubnet() {
        val release = lanCandidates("192.168.42.8", debug = false, prefix = 20).toSet()
        assertEquals(3 * 4093, release.size)
        assertTrue("http://192.168.41.113:8746" in release)
        assertFalse("http://192.168.32.0:8746" in release)
        assertFalse("http://192.168.47.255:8746" in release)
        assertFalse("http://192.168.48.1:8746" in release)
    }

    @Test
    fun rejectsMalformedAddressesWhenBuildingScanCandidates() {
        assertFalse(lanCandidates("192.168.bad.42.8", debug = false, prefix = 20).any())
    }

    @Test
    fun identifiesGatewayCookiesByTransportAndPort() {
        assertEquals("wingmate_share_8747", sessionCookieName("http://192.168.1.8:8747"))
        assertEquals("wingmate_share_80", sessionCookieName("http://192.168.1.8"))
        assertEquals("wingmate_public", sessionCookieName("https://example.org"))
    }

    @Test
    fun extractsSessionCookieAcrossMultipleSetCookieHeaders() {
        val token = UUID.randomUUID().toString()
        val device = UUID.randomUUID().toString()
        val lan = "http://192.168.1.8:8746"
        val headers =
            mapOf(
                null to listOf("HTTP/1.1 204 No Content"),
                "set-cookie" to
                    listOf(
                        "wingmate_device_0123456789abcdef=$device; Path=/; HttpOnly",
                        "wingmate_share_8746=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict",
                    ),
            )
        assertEquals(
            "wingmate_share_8746=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict",
            extractSessionCookie(headers, lan),
        )
        val httpsHeaders =
            mapOf(
                "Set-Cookie" to listOf("wingmate_device_abc=$device; Path=/; Secure"),
                "set-cookie" to listOf("wingmate_public=$token; Path=/; Secure"),
            )
        assertEquals(
            "wingmate_public=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict; Secure",
            extractSessionCookie(httpsHeaders, "https://example.org"),
        )
        assertNull(
            extractSessionCookie(
                mapOf("set-cookie" to listOf("wingmate_share_8746=not-a-uuid; Path=/")),
                lan,
            ),
        )
    }

    @Test
    fun submitPairingDistinguishesUnreachableFromHostConflictAndSendsNativeDevice() {
        val hostId = UUID.randomUUID().toString()
        val otherHostId = UUID.randomUUID().toString()
        val token = UUID.randomUUID().toString()
        val proof = UUID.randomUUID()
        val currentHostId = AtomicReference<String?>(hostId)
        val loginCalled = AtomicBoolean(false)
        val receivedDevice = AtomicReference<String?>(null)
        val receivedHostId = AtomicReference<String?>(null)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val port = server.address.port
        val origin = "http://127.0.0.1:$port"
        server.createContext("/_wingmate") { exchange ->
            val id = currentHostId.get()
            if (id == null) {
                exchange.sendResponseHeaders(503, -1)
            } else {
                val payload =
                    """{"product":"wingmate","transport":"lan","host_id":"$id","name":"test","password":true}"""
                        .toByteArray()
                exchange.responseHeaders.add("Content-Type", "application/json")
                exchange.sendResponseHeaders(200, payload.size.toLong())
                exchange.responseBody.use { it.write(payload) }
            }
        }
        server.createContext("/_wingmate/login") { exchange ->
            loginCalled.set(true)
            receivedHostId.set(exchange.requestHeaders.getFirst("X-Wingmate-Host-Id"))
            receivedDevice.set(exchange.requestHeaders.getFirst("X-Wingmate-Device"))
            exchange.requestBody.use { it.readBytes() }
            exchange.responseHeaders.add(
                "Set-Cookie",
                "wingmate_share_$port=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict",
            )
            exchange.responseHeaders.add(
                "Set-Cookie",
                "wingmate_device_1234=${UUID.randomUUID()}; Path=/; HttpOnly; SameSite=Strict",
            )
            exchange.sendResponseHeaders(204, -1)
        }
        server.createContext("/_wingmate/session") { exchange ->
            val id = currentHostId.get()
            if (
                id == null ||
                    exchange.requestHeaders.getFirst("Cookie") != "wingmate_share_$port=$token"
            ) {
                exchange.sendResponseHeaders(401, -1)
            } else {
                exchange.responseHeaders.add("X-Wingmate-Host-Id", id)
                exchange.sendResponseHeaders(204, -1)
            }
        }
        server.start()
        try {
            val host = DiscoveredHost(origin, HostIdentity("test", true, hostId))
            val ok = submitPairing(host, "sample-password", invite = false, deviceProof = proof)
            assertEquals(204, ok.status)
            assertEquals(
                "wingmate_share_$port=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict",
                ok.cookie,
            )
            assertEquals(hostId, receivedHostId.get())
            assertEquals("android:$proof", receivedDevice.get())
            val cookie = requireNotNull(ok.cookie)
            assertTrue(hasSession(host, cookie))

            loginCalled.set(false)
            currentHostId.set(otherHostId)
            assertFalse(hasSession(host, cookie))
            val conflict =
                submitPairing(host, "sample-password", invite = false, deviceProof = proof)
            assertEquals(409, conflict.status)
            assertNull(conflict.cookie)
            assertFalse(loginCalled.get())

            loginCalled.set(false)
            currentHostId.set(null)
            val unavailable =
                submitPairing(host, "sample-password", invite = false, deviceProof = proof)
            assertEquals(0, unavailable.status)
            assertNull(unavailable.cookie)
            assertFalse(loginCalled.get())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun manualIpv4UsesDiscoveryPortsOnlyWhenNoPortIsGiven() {
        val ip = "192.168.1.8"
        fun links(input: String, debug: Boolean = false) =
            ConnectionTarget.manualTargets(input, debug).map { it.link }
        assertEquals((8746..8748).map { "http://$ip:$it/" }, links(" $ip "))
        assertEquals((8746..8749).map { "http://$ip:$it/" }, links(ip, debug = true))
        assertEquals(listOf("http://$ip:9000/"), links("$ip:9000"))
        assertEquals(listOf("http://$ip/"), links("$ip:80"))
        assertEquals(listOf("http://$ip/"), links("http://$ip/"))
        val invite = "http://$ip:8747/?auth=keep%2Bthis"
        assertEquals(listOf(invite), links(invite))
        for (invalid in
            listOf("192.168.1.256", "$ip:0", "$ip:65536", "$ip:", "$ip/path")) assertTrue(
            invalid,
            links(invalid).isEmpty(),
        )
    }

    @Test
    fun acceptsGatewayLinksAndManualAddresses() {
        val lan = "http://192.168.1.8:3210"
        val tunnel = "https://wingmate-test.trycloudflare.com"
        val link = "$lan/?auth=keep%2Bthis"
        assertEquals(ConnectionTarget(lan, link), ConnectionTarget.parse("""{"url":"$link"}"""))
        assertEquals("keep+this", ConnectionTarget.parse(link)?.inviteCode)
        assertNull(ConnectionTarget.parse(lan)?.inviteCode)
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

    @Test
    fun normalizesAndFormatsSixDigitPairingCodes() {
        assertEquals("482915", normalizeShortPairingCode("482915"))
        assertEquals("482915", normalizeShortPairingCode(" 482 915 "))
        assertEquals("482915", normalizeShortPairingCode("482-915"))
        assertNull(normalizeShortPairingCode("48291"))
        assertNull(normalizeShortPairingCode("4829157"))
        assertNull(normalizeShortPairingCode("48291a"))
        assertEquals("482 915", formatShortPairingCode("482915"))
        assertEquals("4829", formatShortPairingCode("4829"))
    }

    @Test
    fun hmacSha256MatchesRfc4231VectorAndParsesDeviceKeyHeader() {
        assertEquals(
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
            hmacSha256Hex("Jefe", "what do ya want for nothing?"),
        )
        val validKey = "a".repeat(64)
        assertEquals(
            validKey,
            extractDeviceKeyHeader(mapOf("X-Wingmate-Device-Key" to listOf(validKey))),
        )
        assertNull(extractDeviceKeyHeader(mapOf("X-Wingmate-Device-Key" to listOf("too-short"))))
        val token = UUID.randomUUID().toString()
        val cookie =
            extractSessionCookie(
                mapOf(
                    "Set-Cookie" to
                        listOf("wingmate_public=$token; Path=/; Max-Age=12345; HttpOnly; Secure"),
                ),
                "https://named.example",
            )
        assertEquals(
            "wingmate_public=$token; Path=/; Max-Age=12345; HttpOnly; SameSite=Strict; Secure",
            cookie,
        )
    }
}
