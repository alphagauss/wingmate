package dev.wingmate.mobile.ssh

import java.io.Closeable
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class SshPairRequired : IOException("Wingmate pairing is required")

class WingmateHostChanged : IOException("Wingmate host identity changed")

class GatewayConnection
private constructor(
    val target: SshTarget,
    private val credential: SshCredential,
    initial: SshSession,
    port: Int,
    val identity: SshGatewayIdentity,
    val fingerprint: String,
    val token: String,
) : Closeable {
    private data class Upstream(val ssh: SshSession, val port: Int) {
        fun open() = GatewayEndpoint(ssh, port) to ssh.openGateway(port)
    }

    private val upstream = AtomicReference(Upstream(initial, port))
    private val recovery = AtomicReference<SshCancellation?>()
    private val closed = AtomicBoolean()
    private val recoveryLock = Any()
    private var lastFailureAt = 0L
    private val relay = GatewayRelay(identity.id, token, ::dial)
    val origin
        get() = relay.origin

    val cookie
        get() = relay.cookie

    private fun dial(): Pair<GatewayEndpoint, SshStream> {
        if (closed.get()) throw IOException("SSH connection is closed")
        val failed = upstream.get()
        try {
            return failed.open()
        } catch (unavailable: IOException) {
            return synchronized(recoveryLock) {
                if (closed.get()) throw unavailable
                val current = upstream.get()
                if (current !== failed) return@synchronized current.open()
                if (lastFailureAt != 0L && System.nanoTime() - lastFailureAt < 3_000_000_000)
                    throw unavailable
                val cancellation = SshCancellation()
                recovery.set(cancellation)
                var replacement: SshSession? = null
                try {
                    if (closed.get()) throw unavailable
                    val next = SshSession.connect(target, credential, fingerprint, cancellation)
                    replacement = next
                    val address = WingmateGateway(next).discover(target.executable)
                    val endpoint = GatewayEndpoint(next, address.port)
                    if (endpoint.inspect().id != identity.id) throw WingmateHostChanged()
                    if (!endpoint.hasSession(identity.id, token)) throw SshPairRequired()
                    val candidate = Upstream(next, address.port)
                    upstream.set(candidate)
                    if (closed.get()) throw unavailable
                    cancellation.detach()
                    replacement = null
                    failed.ssh.close()
                    candidate.open()
                } catch (failure: Exception) {
                    lastFailureAt = System.nanoTime()
                    throw IOException("SSH gateway could not be reconnected", failure)
                } finally {
                    replacement?.close()
                    recovery.set(null)
                }
            }
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        recovery.get()?.cancel()
        relay.close()
        upstream.get().ssh.close()
    }

    companion object {
        fun prepare(
            ssh: SshSession,
            target: SshTarget,
            credential: SshCredential,
            expectedHostId: String?,
            savedToken: String?,
            allowPairing: Boolean,
            deviceProof: (String) -> String,
        ): GatewayConnection {
            val gateway = WingmateGateway(ssh)
            val address = gateway.discover(target.executable)
            val endpoint = GatewayEndpoint(ssh, address.port)
            val identity = endpoint.inspect()
            if (expectedHostId != null && expectedHostId != identity.id) throw WingmateHostChanged()
            val token =
                if (savedToken != null) {
                    if (!endpoint.hasSession(identity.id, savedToken)) throw SshPairRequired()
                    if (expectedHostId == null)
                        identity.id?.let { endpoint.bindSession(it, deviceProof(it), savedToken) }
                    savedToken
                } else {
                    if (!allowPairing) throw SshPairRequired()
                    val pairing = gateway.discover(target.executable, pair = true)
                    if (pairing.port != address.port)
                        throw IOException("Wingmate gateway moved during pairing")
                    endpoint.pair(
                        identity.id,
                        deviceProof,
                        checkNotNull(pairing.pairingCode),
                    )
                }
            return GatewayConnection(
                target,
                credential,
                ssh,
                address.port,
                identity,
                ssh.fingerprint,
                token,
            )
        }
    }
}
