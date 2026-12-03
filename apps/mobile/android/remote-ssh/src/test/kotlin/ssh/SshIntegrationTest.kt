package dev.wingmate.mobile.ssh

import com.jcraft.jsch.JSch
import com.jcraft.jsch.KeyPair
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.KeyPairGenerator
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.apache.sshd.common.file.virtualfs.VirtualFileSystemFactory
import org.apache.sshd.common.keyprovider.KeyPairProvider
import org.apache.sshd.server.Environment
import org.apache.sshd.server.ExitCallback
import org.apache.sshd.server.SshServer
import org.apache.sshd.server.channel.ChannelSession
import org.apache.sshd.server.command.Command
import org.apache.sshd.server.forward.AcceptAllForwardingFilter
import org.apache.sshd.sftp.server.SftpSubsystemFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SshIntegrationTest {
    @get:Rule val files = TemporaryFolder()

    @Test(timeout = 30_000)
    fun checksHostTrustBeforeAuthenticationAndForwardsTheGateway() {
        val attempts = AtomicInteger()
        val remote = files.newFolder("remote")
        val server =
            SshServer.setUpDefaultServer().apply {
                host = "127.0.0.1"
                port = 0
                keyPairProvider =
                    KeyPairProvider.wrap(KeyPairGenerator.getInstance("RSA").generateKeyPair())
                passwordAuthenticator =
                    org.apache.sshd.server.auth.password.PasswordAuthenticator { user, password, _
                        ->
                        attempts.incrementAndGet()
                        user == "fixture" && password == "fixture-password"
                    }
                publickeyAuthenticator =
                    org.apache.sshd.server.auth.pubkey.PublickeyAuthenticator { user, _, _ ->
                        user == "fixture"
                    }
                forwardingFilter = AcceptAllForwardingFilter.INSTANCE
                fileSystemFactory = VirtualFileSystemFactory(remote.toPath())
                subsystemFactories = listOf(SftpSubsystemFactory())
                commandFactory =
                    org.apache.sshd.server.command.CommandFactory { _, command ->
                        PrintCommand(command)
                    }
                start()
            }
        try {
            val target = SshTarget.parse("127.0.0.1", server.port, "fixture", null)
            val password = SshCredential.Password("fixture-password")
            val fingerprint =
                assertThrows(ConfirmSshHost::class.java) {
                        SshSession.connect(target, password, null, SshCancellation()).close()
                    }
                    .fingerprint
            assertThrows(SshHostChanged::class.java) {
                SshSession.connect(target, password, "SHA256:old", SshCancellation()).close()
            }
            assertEquals(0, attempts.get())
            assertThrows(SshLoginFailed::class.java) {
                SshSession.connect(
                        target,
                        SshCredential.Password("incorrect"),
                        fingerprint,
                        SshCancellation(),
                    )
                    .close()
            }
            SshSession.connect(target, password, fingerprint, SshCancellation()).use { ssh ->
                assertEquals("sh -c 'printf fixture'", ssh.exec("printf fixture", 5).stdout)
                ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).use { upstream ->
                    val exchange = FutureTask {
                        upstream.accept().use { socket ->
                            socket.soTimeout = 5000
                            val request = readHead(socket.getInputStream().buffered())
                            assertEquals("GET /_wingmate HTTP/1.1", request.line)
                            val body =
                                """{"product":"wingmate","transport":"local","host_id":"f40ed166-ff12-4715-bbb6-209a790bab6f"}"""
                            socket
                                .getOutputStream()
                                .wire(
                                    "HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n$body",
                                )
                        }
                    }
                    Thread(exchange, "fixture-gateway").apply { isDaemon = true }.start()
                    assertEquals(
                        SshGatewayIdentity("f40ed166-ff12-4715-bbb6-209a790bab6f", ""),
                        GatewayEndpoint(ssh, upstream.localPort).inspect(),
                    )
                    exchange.get(5, TimeUnit.SECONDS)
                }
                val source = files.newFile("download").apply { writeText("fixture-payload") }
                val progress = mutableListOf<Long>()
                RemoteInstall(ssh, files.root, SshCancellation())
                    .transfer(source, "/uploaded", source.length(), progress::add)
                assertEquals(source.readText(), remote.resolve("uploaded").readText())
                assertEquals(source.length(), progress.last())
            }
            val key = KeyPair.genKeyPair(JSch(), KeyPair.RSA, 2048)
            val encoded = ByteArrayOutputStream()
            try {
                key.writePrivateKey(encoded, "fixture-passphrase".toByteArray())
            } finally {
                key.dispose()
            }
            val credentials = SshCredential.PrivateKey(encoded.toByteArray(), "fixture-passphrase")
            assertThrows(SshLoginFailed::class.java) {
                val wrong = SshCredential.PrivateKey(encoded.toByteArray(), "wrong-passphrase")
                SshSession.connect(target, wrong, fingerprint, SshCancellation()).close()
            }
            repeat(2) {
                SshSession.connect(target, credentials, fingerprint, SshCancellation()).use { ssh ->
                    assertEquals(fingerprint, ssh.fingerprint)
                }
            }
        } finally {
            server.stop(true)
        }
    }

    private class PrintCommand(private val command: String) : Command {
        private lateinit var output: OutputStream
        private lateinit var callback: ExitCallback

        override fun setInputStream(input: InputStream) = Unit

        override fun setOutputStream(output: OutputStream) {
            this.output = output
        }

        override fun setErrorStream(err: OutputStream) = Unit

        override fun setExitCallback(callback: ExitCallback) {
            this.callback = callback
        }

        override fun start(channel: ChannelSession, env: Environment) {
            output.write(command.toByteArray())
            output.flush()
            callback.onExit(0)
        }

        override fun destroy(channel: ChannelSession) = Unit
    }
}
