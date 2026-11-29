package dev.wingmate.mobile.ssh

import com.jcraft.jsch.ChannelDirectTCPIP
import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.HostKey
import com.jcraft.jsch.HostKeyRepository
import com.jcraft.jsch.JSch
import com.jcraft.jsch.JSchException
import com.jcraft.jsch.Session
import com.jcraft.jsch.SocketFactory
import com.jcraft.jsch.UserInfo
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import kotlin.io.encoding.Base64

class ConfirmSshHost(val fingerprint: String) : IOException("Confirm SSH server fingerprint")

class SshHostChanged(val expected: String, val actual: String) :
    IOException("SSH server fingerprint changed")

class SshLoginFailed(cause: Throwable) : IOException("SSH authentication failed", cause)

data class SshCommandResult(val exitCode: Int, val stdout: String, val stderr: String)

class SshStream
internal constructor(
    val input: InputStream,
    val output: OutputStream,
    private val disconnect: () -> Unit,
) : Closeable {
    override fun close() = disconnect()
}

class SshSession
private constructor(
    internal val session: Session,
    val fingerprint: String,
) : Closeable {
    fun exec(command: String, seconds: Long): SshCommandResult {
        val channel = session.openChannel("exec") as ChannelExec
        try {
            channel.setCommand("sh -c ${shellQuote(command)}")
            val input = channel.inputStream
            val errors = channel.errStream
            channel.connect(8_000)
            val deadline = System.nanoTime() + seconds * 1_000_000_000
            val buffer = ByteArray(8192)
            val stdout = ByteArrayOutputStream()
            val stderr = ByteArrayOutputStream()
            fun drain(source: InputStream, destination: ByteArrayOutputStream): Boolean {
                val available = source.available()
                if (available == 0) return false
                val count = source.read(buffer, 0, minOf(available, buffer.size))
                if (count <= 0) return false
                if (destination.size() + count > 64 * 1024)
                    throw IOException("SSH command output is too large")
                destination.write(buffer, 0, count)
                return true
            }
            while (System.nanoTime() < deadline) {
                val out = drain(input, stdout)
                val err = drain(errors, stderr)
                if (!out && !err) {
                    if (channel.isClosed) {
                        if (channel.exitStatus < 0)
                            throw IOException("SSH command did not return an exit status")
                        return SshCommandResult(
                            channel.exitStatus,
                            stdout.toString("UTF-8"),
                            stderr.toString("UTF-8"),
                        )
                    }
                    Thread.sleep(20)
                }
            }
            throw IOException("SSH command timed out")
        } finally {
            channel.disconnect()
        }
    }

    fun openGateway(port: Int): SshStream {
        require(port in 1..65535)
        val channel = session.openChannel("direct-tcpip") as ChannelDirectTCPIP
        try {
            channel.setHost("127.0.0.1")
            channel.setPort(port)
            channel.setOrgIPAddress("127.0.0.1")
            channel.setOrgPort(0)
            val input = channel.inputStream
            val output = channel.outputStream
            channel.connect(8_000)
            return SshStream(input, output, channel::disconnect)
        } catch (failure: Exception) {
            channel.disconnect()
            throw IOException("SSH server could not forward the Wingmate gateway", failure)
        }
    }

    override fun close() = session.disconnect()

    companion object {
        fun connect(
            target: SshTarget,
            credential: SshCredential,
            trusted: String?,
            cancellation: SshCancellation,
        ): SshSession {
            val client = JSch()
            val verifier = VerifyHost(trusted)
            client.setHostKeyRepository(verifier)
            val session = client.getSession(target.username, target.host, target.port)
            session.setConfig("StrictHostKeyChecking", "yes")
            session.setConfig("enable_auth_none", "no")
            session.setServerAliveInterval(15_000)
            session.setServerAliveCountMax(3)
            session.setSocketFactory(
                object : SocketFactory {
                    override fun createSocket(host: String, port: Int): Socket =
                        Socket().also { socket ->
                            try {
                                cancellation.attach(socket)
                                socket.connect(InetSocketAddress(host, port), 15_000)
                            } catch (failure: Exception) {
                                socket.close()
                                throw failure
                            }
                        }

                    override fun getInputStream(socket: Socket) = socket.getInputStream()

                    override fun getOutputStream(socket: Socket) = socket.getOutputStream()
                },
            )
            try {
                when (credential) {
                    is SshCredential.Password -> {
                        require(credential.value.isNotEmpty()) { "SSH password is required" }
                        session.setConfig("PreferredAuthentications", "password")
                        val password = credential.value.toByteArray()
                        try {
                            session.setPassword(password)
                        } finally {
                            password.fill(0)
                        }
                    }
                    is SshCredential.PrivateKey -> {
                        session.setConfig("PreferredAuthentications", "publickey")
                        val passphrase = credential.passphrase?.toByteArray()
                        try {
                            client.addIdentity(
                                "Wingmate",
                                credential.bytes,
                                null,
                                passphrase,
                            )
                        } catch (failure: JSchException) {
                            throw SshLoginFailed(failure)
                        } finally {
                            passphrase?.fill(0)
                        }
                    }
                }
                session.connect(15_000)
                cancellation.check()
                return SshSession(session, checkNotNull(verifier.actual))
            } catch (failure: Exception) {
                session.disconnect()
                cancellation.check()
                verifier.failure?.let { throw it }
                if (failure is JSchException && failure.message.orEmpty().startsWith("Auth fail")) {
                    throw SshLoginFailed(failure)
                }
                throw failure
            } finally {
                client.removeAllIdentity()
            }
        }
    }
}

internal fun shellQuote(value: String): String = "'${value.replace("'", "'\\''")}'"

internal class VerifyHost(private val trusted: String?) : HostKeyRepository {
    var actual: String? = null
        private set

    var failure: IOException? = null
        private set

    override fun check(host: String, key: ByteArray): Int {
        val hash = MessageDigest.getInstance("SHA-256").digest(key)
        val fingerprint = "SHA256:" + Base64.withPadding(Base64.PaddingOption.ABSENT).encode(hash)
        actual = fingerprint
        if (trusted == fingerprint) return HostKeyRepository.OK
        if (trusted == null) {
            failure = ConfirmSshHost(fingerprint)
            return HostKeyRepository.NOT_INCLUDED
        }
        failure = SshHostChanged(trusted, fingerprint)
        return HostKeyRepository.CHANGED
    }

    override fun add(hostkey: HostKey, userinfo: UserInfo?) = Unit

    override fun remove(host: String, type: String) = Unit

    override fun remove(host: String, type: String, key: ByteArray) = Unit

    override fun getKnownHostsRepositoryID() = "Wingmate"

    override fun getHostKey(): Array<HostKey> = emptyArray()

    override fun getHostKey(host: String, type: String?): Array<HostKey> = emptyArray()
}
