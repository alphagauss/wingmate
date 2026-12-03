package dev.wingmate.mobile.ssh

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GatewayRelayTest {
    private val host = "f40ed166-ff12-4715-bbb6-209a790bab6f"
    private val token = "2a93e7c0-06a5-4713-91fb-364902a2fe36"

    @Test(timeout = 8_000)
    fun forwardsDataInBothDirectionsAfterWebSocketUpgrade() {
        ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { server ->
            val endpoint =
                GatewayEndpoint(server.localPort) {
                    val channel = Socket("127.0.0.1", server.localPort)
                    SshStream(channel.getInputStream(), channel.getOutputStream(), channel::close)
                }
            val response = FutureTask {
                server.accept().use { socket ->
                    val input = socket.getInputStream().buffered()
                    val output = socket.getOutputStream()
                    assertEquals("websocket", readHead(input)["upgrade"])
                    output.wire(
                        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
                    )
                    assertEquals(17, input.read())
                    output.write(42)
                }
            }
            Thread(response, "fixture-websocket").apply { isDaemon = true }.start()
            GatewayRelay(host, token) { endpoint to endpoint.dial() }
                .use { relay ->
                    val uri = URI(relay.origin)
                    Socket(uri.host, uri.port).use { browser ->
                        browser.soTimeout = 3000
                        val output = browser.getOutputStream()
                        output.wire(
                            "GET /ws HTTP/1.1\r\nHost: ${uri.authority}\r\n" +
                                "Cookie: ${relay.cookie.substringBefore(';')}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
                        )
                        val input = browser.getInputStream().buffered()
                        assertEquals(101, readHead(input).status)
                        output.write(17)
                        assertEquals(42, input.read())
                        response.get(3, TimeUnit.SECONDS)
                    }
                }
        }
    }

    @Test
    fun pairsWithHostIdentityAndNativeDeviceProof() {
        val out = ByteArrayOutputStream()
        val reply =
            "HTTP/1.1 204 No Content\r\nX-Wingmate-Host-Id: $host\r\n" +
                "Set-Cookie: wingmate_share_8746=$token; HttpOnly\r\n\r\n"
        val endpoint =
            GatewayEndpoint(8746) {
                SshStream(ByteArrayInputStream(reply.toByteArray()), out) {}
            }
        assertEquals(token, endpoint.pair(host, { token }, host))
        assertTrue(endpoint.hasSession(host, token))
        val sent = out.toString("UTF-8")
        assertTrue(sent.contains("X-Wingmate-Host-Id: $host"))
        assertTrue(sent.contains("X-Wingmate-Device: android:$token"))
    }

    @Test
    fun scopesTheRelayToItsWorkbenchAndRewritesGatewayHeaders() {
        val upstream = ByteArrayOutputStream()
        val endpoint =
            GatewayEndpoint(8746) {
                val response =
                    "HTTP/1.1 302 Found\r\nContent-Length: 0\r\n" +
                        "Location: http://127.0.0.1:8746/next\r\nSet-Cookie: private=secret\r\n\r\n"
                SshStream(ByteArrayInputStream(response.toByteArray()), upstream) {}
            }
        GatewayRelay(host, token) { endpoint to endpoint.dial() }
            .use { relay ->
                val location = URI(relay.origin)
                fun send(headers: String): String =
                    Socket(location.host, location.port).use { socket ->
                        socket.soTimeout = 2000
                        socket
                            .getOutputStream()
                            .wire("GET / HTTP/1.1\r\nHost: ${location.authority}\r\n$headers\r\n")
                        socket.getInputStream().bufferedReader().readText()
                    }
                assertTrue(send("").startsWith("HTTP/1.1 403"))
                val grant = relay.cookie.substringBefore(';')
                assertTrue(
                    send("Cookie: $grant\r\nOrigin: http://127.0.0.1:2345\r\n")
                        .startsWith("HTTP/1.1 403"),
                )
                val response =
                    send(
                        "Cookie: $grant; unrelated=secret\r\nOrigin: ${relay.origin}\r\nX-Wingmate-Device: fake\r\n",
                    )
                assertTrue(response.contains("Location: ${relay.origin}/next"))
                assertFalse(response.contains("Set-Cookie", true))
                val forwarded = upstream.toString("UTF-8")
                assertTrue(forwarded.contains("Host: 127.0.0.1:8746"))
                assertTrue(forwarded.contains("Origin: http://127.0.0.1:8746"))
                assertTrue(forwarded.contains("Cookie: wingmate_share_8746=$token"))
                assertFalse(forwarded.contains("unrelated"))
                assertFalse(forwarded.contains("X-Wingmate-Device"))
            }
    }

    @Test
    fun acceptsChunkedGatewayIdentity() {
        val body = """{"product":"wingmate","transport":"local","host_id":"$host","name":"test"}"""
        val response =
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n$body\r\n0\r\n\r\n"
        val endpoint =
            GatewayEndpoint(8746) {
                SshStream(ByteArrayInputStream(response.toByteArray()), ByteArrayOutputStream()) {}
            }
        assertEquals(SshGatewayIdentity(host, "test"), endpoint.inspect())
    }
}
