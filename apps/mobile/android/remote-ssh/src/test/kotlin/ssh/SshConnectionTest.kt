package dev.wingmate.mobile.ssh

import com.jcraft.jsch.HostKeyRepository
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SshConnectionTest {
    @Test
    fun normalizesSshAccountsAndQuotesExecutablePaths() {
        val target = SshTarget.parse(" Example.COM ", 2222, " user ", "/home/user/Wingmate's bin")
        assertEquals("user@example.com:2222", target.address)
        assertEquals("'/home/user/Wingmate'\\''s bin'", shellQuote(target.executable!!))
        assertEquals(
            SshTarget.parse("[::1]", 22, "user", null),
            SshTarget.parse("0:0:0:0:0:0:0:1", 22, "user", null),
        )
        assertThrows(IllegalArgumentException::class.java) {
            SshTarget.parse("host", 22, "user", "./wingmate")
        }
    }

    @Test
    fun acceptsOnlyTheApprovedHostFingerprint() {
        val key = byteArrayOf(1, 2, 3)
        val unknown = VerifyHost(null)
        assertEquals(HostKeyRepository.NOT_INCLUDED, unknown.check("server", key))
        val approved = (unknown.failure as ConfirmSshHost).fingerprint
        val trusted = VerifyHost(approved)
        assertEquals(HostKeyRepository.OK, trusted.check("server", key))
        assertEquals(HostKeyRepository.CHANGED, trusted.check("server", byteArrayOf(4)))
        assertEquals(approved, (trusted.failure as SshHostChanged).expected)
    }

    @Test
    fun discoversLoopbackWithoutIssuingAReplacementPairingLink() {
        val gateway = WingmateGateway { command, timeout ->
            assertTrue(command.contains("service-start"))
            assertTrue(command.trimEnd().endsWith("connect-info"))
            assertEquals(150L, timeout)
            SshCommandResult(0, output(), "")
        }
        val address = gateway.discover(null)
        assertEquals(8746, address.port)
        assertNull(address.pairingCode)
        val paired = parseAddress(output(), true)
        assertEquals("15f88c0a-15ae-4ddd-9c91-f913326cbf38", paired.pairingCode)
        assertThrows(java.io.IOException::class.java) {
            parseAddress(output().replace("127.0.0.1:8746", "192.0.2.1:8746"), true)
        }
    }

    private fun output() =
        """
        Welcome!
        __wingmate_connect_info__
        {
          "schema_version": 1,
          "host": "127.0.0.1",
          "port": 8746,
          "url": "http://127.0.0.1:8746/",
          "pairing_url": "http://127.0.0.1:8746/?auth=15f88c0a-15ae-4ddd-9c91-f913326cbf38"
        }
        """
            .trimIndent()
}
