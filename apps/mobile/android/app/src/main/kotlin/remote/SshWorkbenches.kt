package dev.wingmate.mobile.remote

import androidx.webkit.ProfileStore
import dev.wingmate.mobile.ssh.GatewayConnection
import java.util.UUID

internal const val SSH_WORKBENCH = "sshWorkbench"
private const val PROFILE_PREFIX = "wingmate-ssh-"

internal data class SshWorkbench(val connection: GatewayConnection, val profileId: String)

internal object SshWorkbenches {
    // Activity handoff and WebView profiles are managed on the main thread.
    private val connections = mutableMapOf<String, SshWorkbench>()
    private var recoveredProfiles = false

    fun register(connection: GatewayConnection, profileId: String): String =
        "$PROFILE_PREFIX${UUID.randomUUID()}"
            .also { connections[it] = SshWorkbench(connection, profileId) }

    fun get(id: String): SshWorkbench? = connections[id]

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
        connections.remove(id)?.let { Thread { it.connection.close() }.start() }
    }
}
