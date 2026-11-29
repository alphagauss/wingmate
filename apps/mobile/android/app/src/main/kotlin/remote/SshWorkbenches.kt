package dev.wingmate.mobile.remote

import androidx.webkit.ProfileStore
import dev.wingmate.mobile.ssh.GatewayConnection
import java.util.UUID

internal const val SSH_WORKBENCH = "sshWorkbench"
private const val PROFILE_PREFIX = "wingmate-ssh-"

internal object SshWorkbenches {
    // Activity handoff and WebView profiles are managed on the main thread.
    private val connections = mutableMapOf<String, GatewayConnection>()
    private var recoveredProfiles = false

    fun register(connection: GatewayConnection): String =
        "$PROFILE_PREFIX${UUID.randomUUID()}".also { connections[it] = connection }

    fun get(id: String): GatewayConnection? = connections[id]

    fun pruneProfiles(store: ProfileStore) {
        if (recoveredProfiles) return
        recoveredProfiles = true
        for (name in store.allProfileNames) {
            if (name.startsWith(PROFILE_PREFIX) && name !in connections) {
                runCatching { store.deleteProfile(name) }
            }
        }
    }

    fun release(id: String) {
        connections.remove(id)?.let { connection -> Thread { connection.close() }.start() }
    }
}
