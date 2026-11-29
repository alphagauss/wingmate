package dev.wingmate.mobile.ssh

import java.net.InetAddress

@ConsistentCopyVisibility
data class SshTarget
private constructor(
    val host: String,
    val port: Int,
    val username: String,
    val executable: String?,
) {
    val authority: String
        get() = if (':' in host) "[$host]:$port" else "$host:$port"

    val address: String
        get() = "$username@$authority"

    companion object {
        fun parse(host: String, port: Int, username: String, executable: String?): SshTarget {
            val address = host.trim().removeSurrounding("[", "]").lowercase()
            val normalized =
                if (':' in address && address.matches(Regex("[0-9a-f:.]+"))) {
                    runCatching { InetAddress.getByName(address).hostAddress }.getOrNull()
                } else address.takeIf { it.matches(Regex("[a-z0-9._-]{1,253}")) }
            require(normalized != null) { "Invalid SSH host" }
            val user = username.trim()
            require(port in 1..65535 && user.length in 1..256 && user.none(Char::isISOControl)) {
                "Invalid SSH username or port"
            }
            val path = executable?.trim()?.ifEmpty { null }
            require(
                path == null ||
                    (path.startsWith('/') && path.length <= 4096 && path.none(Char::isISOControl)),
            ) {
                "Wingmate executable must be an absolute path"
            }
            return SshTarget(normalized, port, user, path)
        }
    }
}

sealed interface SshCredential {
    class Password(val value: String) : SshCredential

    class PrivateKey(val bytes: ByteArray, val passphrase: String?) : SshCredential
}
