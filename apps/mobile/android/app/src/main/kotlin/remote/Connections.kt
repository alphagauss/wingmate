package dev.wingmate.mobile.remote

import android.content.Context
import android.content.pm.ApplicationInfo
import android.net.ConnectivityManager
import android.net.Network
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.webkit.CookieManager
import dev.wingmate.mobile.network.lanAddresses
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.io.encoding.Base64
import kotlin.math.abs
import org.json.JSONArray
import org.json.JSONObject

internal data class ConnectionTarget(val origin: String, val link: String) {
    val inviteCode: String?
        get() = URI(link).query?.removePrefix("auth=")

    companion object {
        fun manualTargets(raw: String, debug: Boolean): List<ConnectionTarget> {
            val input = raw.trim()
            if (isBareIpv4(input)) {
                return lanPorts(debug).map { port ->
                    val origin = "http://$input:$port"
                    ConnectionTarget(origin, "$origin/")
                }
            }
            return listOfNotNull(parse(input))
        }

        fun parse(raw: String, manual: Boolean = false): ConnectionTarget? {
            if (raw.length > 8192) return null
            val input = raw.trim()
            val address =
                if (input.startsWith('{')) {
                    (runCatching { JSONObject(input).opt("url") }.getOrNull() as? String)?.trim()
                        ?: return null
                } else input
            if (address.length > 8192 || address.any { it.isWhitespace() || it.isISOControl() })
                return null

            // The gateway serves LAN IPv4 over HTTP and public hostnames over HTTPS.
            val prefix =
                when {
                    "://" in address -> ""
                    address
                        .substringBefore('/')
                        .substringBefore('?')
                        .matches(Regex("[A-Za-z0-9_.-]+:[0-9]+")) -> "http://"
                    manual -> "https://"
                    else -> return null
                }
            val url = runCatching { URI(prefix + address) }.getOrNull() ?: return null
            val host = url.host?.lowercase() ?: return null
            if (
                url.rawUserInfo != null ||
                    url.rawFragment != null ||
                    ':' in host ||
                    url.rawPath.orEmpty().removePrefix("/").isNotEmpty() ||
                    url.port !in -1..65535 ||
                    url.port == 0
            )
                return null
            val lan =
                host.split('.').let { parts ->
                    parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 }
                }
            val scheme = if (lan) "http" else "https"
            if (!scheme.equals(url.scheme, ignoreCase = true)) return null
            val query = url.rawQuery
            if (query != null && (!query.startsWith("auth=") || query.length == 5 || '&' in query))
                return null
            val defaultPort = if (lan) 80 else 443
            val origin =
                if (url.port == -1 || url.port == defaultPort) "$scheme://$host"
                else "$scheme://$host:${url.port}"
            return ConnectionTarget(origin, "$origin/" + if (query == null) "" else "?$query")
        }
    }
}

internal fun originAuthority(origin: String): String = runCatching {
    URI(origin).rawAuthority.orEmpty()
}
    .getOrDefault("")

internal data class SavedConnection(
    val origin: String,
    val name: String = "",
    val hostId: String,
    val hostName: String = "",
    val origins: List<String> = listOf(origin).filter(String::isNotBlank),
    val sshProfiles: List<String> = emptyList(),
    val lastSsh: String? = null,
    val advertised: List<WebRoute>? = null,
) {
    val key: String
        get() = hostId

    val label: String
        get() = name.ifBlank { hostName.ifBlank { originAuthority(origin) } }
}

internal class ConnectionStore(context: Context) {
    private val preferences = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
    private val installation = AtomicFile(File(context.noBackupFilesDir, "connection-identity"))
    private val deviceKeyFile = AtomicFile(File(context.noBackupFilesDir, "device-keys.json"))

    fun entries(): List<SavedConnection> =
        synchronized(preferences) {
            val saved = JSONArray(preferences.getString("history", "[]"))
            buildList {
                for (index in 0 until saved.length()) {
                    val entry = saved.getJSONObject(index)
                    val hostId = entry.optString("host_id").ifEmpty { continue }
                    val origin = entry.getString("origin")
                    val alternatives = entry.optJSONArray("origins")
                    add(
                        SavedConnection(
                            origin,
                            entry.optString("name"),
                            hostId,
                            entry.optString("host_name"),
                            (listOf(origin) +
                                    alternatives
                                        ?.let { values ->
                                            List(values.length()) { values.getString(it) }
                                        }
                                        .orEmpty())
                                .filter(String::isNotBlank)
                                .distinct(),
                            entry.optJSONArray("ssh_profiles").strings(),
                            entry.optString("last_ssh").ifBlank { null },
                            entry.optJSONArray("routes")?.let(::parseRoutes),
                        ),
                    )
                }
            }
        }

    fun remember(origin: String, identity: HostIdentity) = update { entries ->
        rememberConnection(entries, origin, identity)
    }

    fun rememberBackup(origin: String, hostId: String) = update { entries ->
        if (entries.none { it.hostId == hostId }) entries
        else
            entries.mapNotNull {
                if (it.hostId == hostId) it.copy(origins = (it.origins + origin).distinct())
                else it.withoutOrigin(origin)
            }
    }

    fun rememberSsh(hostId: String, name: String, profileId: String) = update { entries ->
        rememberSshConnection(entries, hostId, name, profileId)
    }

    fun updateRoutes(hostId: String, routes: List<WebRoute>) = update { entries ->
        entries.map { if (it.hostId == hostId) it.copy(advertised = routes) else it }
    }

    fun rename(key: String, name: String) = update { entries ->
        entries.map { if (it.key == key) it.copy(name = name.trim()) else it }
    }

    fun forget(key: String) {
        deleteDeviceKey(key)
        update { entries -> entries.filterNot { it.key == key } }
    }

    fun storeDeviceKey(hostId: String, secret: String) {
        if (hostId.isBlank() || !isValidDeviceKey(secret)) return
        synchronized(deviceKeyLock) {
            val encrypted =
                runCatching { encryptDeviceKey(hostId, secret.toByteArray(Charsets.UTF_8)) }
                    .getOrNull() ?: return
            val data = readDeviceKeys()
            data.put(hostId, encrypted)
            writeDeviceKeys(data)
        }
    }

    fun deviceKey(hostId: String): String? {
        if (hostId.isBlank()) return null
        return synchronized(deviceKeyLock) {
            val encrypted =
                readDeviceKeys().optString(hostId).ifBlank {
                    return null
                }
            runCatching { decryptDeviceKey(hostId, encrypted).toString(Charsets.UTF_8) }
                .getOrNull()
                ?.takeIf(::isValidDeviceKey)
        }
    }

    fun hasDeviceKey(hostId: String): Boolean = deviceKey(hostId) != null

    fun deleteDeviceKey(hostId: String) {
        if (hostId.isBlank()) return
        synchronized(deviceKeyLock) {
            val data = readDeviceKeys()
            if (data.remove(hostId) != null) {
                writeDeviceKeys(data)
            }
        }
    }

    private fun readDeviceKeys(): JSONObject =
        try {
            JSONObject(deviceKeyFile.readFully().toString(Charsets.UTF_8))
        } catch (_: Exception) {
            JSONObject()
        }

    private fun writeDeviceKeys(data: JSONObject) {
        val output = deviceKeyFile.startWrite()
        try {
            output.write(data.toString().toByteArray(Charsets.UTF_8))
            deviceKeyFile.finishWrite(output)
        } catch (error: IOException) {
            deviceKeyFile.failWrite(output)
            throw error
        }
    }

    private fun encryptDeviceKey(hostId: String, bytes: ByteArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, deviceKeystoreKey(create = true))
        cipher.updateAAD("device-key:$hostId".toByteArray(Charsets.UTF_8))
        return Base64.encode(cipher.iv + cipher.doFinal(bytes))
    }

    private fun decryptDeviceKey(hostId: String, value: String): ByteArray {
        val bytes = Base64.decode(value)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            deviceKeystoreKey(create = false),
            GCMParameterSpec(128, bytes, 0, 12),
        )
        cipher.updateAAD("device-key:$hostId".toByteArray(Charsets.UTF_8))
        return cipher.doFinal(bytes, 12, bytes.size - 12)
    }

    private fun deviceKeystoreKey(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(DEVICE_KEY_ALIAS, null) as? SecretKey)?.let {
            return it
        }
        check(create) { "Device key is unavailable" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(
                    KeyGenParameterSpec.Builder(
                            DEVICE_KEY_ALIAS,
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build(),
                )
            }
            .generateKey()
    }

    fun deviceProof(hostId: String): UUID =
        synchronized(preferences) {
            val secret =
                try {
                    installation.readFully().toString(Charsets.UTF_8)
                } catch (_: FileNotFoundException) {
                    val id = UUID.randomUUID().toString()
                    val output = installation.startWrite()
                    try {
                        output.write(id.toByteArray(Charsets.UTF_8))
                        installation.finishWrite(output)
                    } catch (error: IOException) {
                        installation.failWrite(output)
                        throw error
                    }
                    id
                }
            val bytes =
                MessageDigest.getInstance("SHA-256").digest("$secret\n$hostId".toByteArray())
            val digest = ByteBuffer.wrap(bytes)
            UUID(digest.long, digest.long)
        }

    private fun update(change: (List<SavedConnection>) -> List<SavedConnection>) =
        synchronized(preferences) {
            val updated = JSONArray()
            change(entries()).take(20).forEach {
                updated.put(
                    JSONObject()
                        .put("origin", it.origin)
                        .put("name", it.name)
                        .put("host_id", it.hostId)
                        .put("host_name", it.hostName)
                        .put("origins", JSONArray(it.origins))
                        .put("ssh_profiles", JSONArray(it.sshProfiles))
                        .put("last_ssh", it.lastSsh)
                        .put(
                            "routes",
                            it.advertised?.let { routes ->
                                JSONArray(
                                    routes.map { route ->
                                        JSONObject()
                                            .put("kind", route.kind)
                                            .put("origin", route.origin)
                                            .apply {
                                                if (!route.interfaceKind.isNullOrBlank()) {
                                                    put("interface_kind", route.interfaceKind)
                                                }
                                                if (!route.interfaceName.isNullOrBlank()) {
                                                    put("interface_name", route.interfaceName)
                                                }
                                            }
                                    },
                                )
                            },
                        ),
                )
            }
            preferences.edit().putString("history", updated.toString()).apply()
        }

    companion object {
        private val deviceKeyLock = Any()
        private const val DEVICE_KEY_ALIAS = "wingmate-host-device-keys"
    }
}

internal fun isValidDeviceKey(value: String): Boolean =
    value.length == 64 && value.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }

internal fun hmacSha256Hex(key: String, message: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    return mac.doFinal(message.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}

internal data class HostIdentity(val name: String, val password: Boolean, val id: String)

private fun JSONArray?.strings(): List<String> =
    if (this == null) emptyList() else List(length(), ::getString)

internal fun rememberSshConnection(
    entries: List<SavedConnection>,
    hostId: String,
    name: String,
    profileId: String,
): List<SavedConnection> {
    val (matched, remaining) = entries.partition { it.hostId == hostId }
    val before = matched.firstOrNull() ?: SavedConnection("", hostId = hostId)
    val updated =
        before.copy(
            name = matched.firstOrNull { it.name.isNotBlank() }?.name.orEmpty(),
            hostName = name,
            sshProfiles = (listOf(profileId) + matched.flatMap { it.sshProfiles }).distinct(),
            lastSsh = profileId,
        )
    return listOf(updated) +
        remaining.mapNotNull { entry ->
            val routes = entry.sshProfiles - profileId
            if (routes.isEmpty() && entry.origins.isEmpty()) null
            else
                entry.copy(
                    sshProfiles = routes,
                    lastSsh = entry.lastSsh.takeIf { it in routes },
                )
        }
}

internal fun rememberConnection(
    entries: List<SavedConnection>,
    origin: String,
    identity: HostIdentity,
): List<SavedConnection> {
    val (matched, remaining) = entries.partition { it.hostId == identity.id }
    return listOf(
        SavedConnection(
            origin,
            matched.firstOrNull { it.name.isNotBlank() }?.name.orEmpty(),
            identity.id,
            identity.name,
            (listOf(origin) + matched.flatMap { it.origins }).distinct(),
            matched.flatMap { it.sshProfiles }.distinct(),
            advertised = matched.firstNotNullOfOrNull { it.advertised },
        ),
    ) + remaining.mapNotNull { it.withoutOrigin(origin) }
}

private fun SavedConnection.withoutOrigin(removed: String): SavedConnection? {
    if (removed !in origins) return this
    val remaining = origins - removed
    if (remaining.isEmpty() && sshProfiles.isEmpty()) return null
    return copy(origin = remaining.firstOrNull().orEmpty(), origins = remaining)
}

internal data class DiscoveredHost(
    val origin: String,
    val identity: HostIdentity,
    val paired: Boolean = false,
) {
    val key: String
        get() = identity.id

    val isLan: Boolean
        get() = origin.startsWith("http://")
}

internal fun normalizeShortPairingCode(raw: String): String? {
    val compact = raw.filterNot { it.isWhitespace() || it == '-' }
    return compact.takeIf { it.length == 6 && it.all(Char::isDigit) }
}

internal fun formatShortPairingCode(code: String): String =
    if (code.length == 6) "${code.substring(0, 3)} ${code.substring(3)}" else code

internal fun inspectConnection(
    origin: String,
    timeout: Int = 3000,
    network: Network? = null,
): HostIdentity? = runCatching {
    val target = URI(origin)
    val lan = target.scheme == "http"
    val connection = gatewayRequest(origin, "/_wingmate", network)
    try {
        connection.connectTimeout = timeout
        connection.readTimeout = timeout
        if (connection.responseCode != HttpURLConnection.HTTP_OK) return null
        val body =
            connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val buffer = CharArray(1024)
                var size = 0
                while (size < buffer.size) {
                    val read = reader.read(buffer, size, buffer.size - size)
                    if (read < 0) break
                    size += read
                }
                String(buffer, 0, size)
            }
        val identity = JSONObject(body)
        if (
            identity.optString("product") != "wingmate" ||
                identity.optString("transport") != (if (lan) "lan" else "public")
        )
            return null
        val id =
            identity
                .optString("host_id")
                .takeIf { it.length == 36 }
                ?.let { runCatching { UUID.fromString(it).toString() }.getOrNull() } ?: return null
        HostIdentity(identity.optString("name"), lan && identity.optBoolean("password"), id)
    } finally {
        connection.disconnect()
    }
}
    .getOrNull()

internal fun inspectRoute(origin: String, hostId: String?, timeout: Int = 3000): DiscoveredHost? =
    inspectConnection(origin, timeout)
        ?.takeIf { hostId == null || it.id == hostId }
        ?.let { DiscoveredHost(origin, it) }

internal fun resolveConnection(
    context: Context,
    target: ConnectionTarget,
    timeout: Int = 3000,
    expected: String? = null,
): DiscoveredHost? {
    inspectRoute(target.origin, expected, timeout)?.let {
        return it
    }
    if (target.link != "${target.origin}/") return null
    val uri = URI(target.origin)
    if (uri.scheme != "http" || !privateIpv4(uri.host)) return null
    val debug = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
    for (port in lanPorts(debug)) {
        if (port == uri.port) continue
        val origin = "http://${uri.host}:$port"
        inspectConnection(origin, 650)
            ?.takeIf { expected == null || it.id == expected }
            ?.let {
                return DiscoveredHost(origin, it)
            }
    }
    return null
}

internal fun resolveSavedConnection(
    context: Context,
    entry: SavedConnection,
    store: ConnectionStore = ConnectionStore(context),
): DiscoveredHost? {
    var reachable: DiscoveredHost? = null
    val hasKey = store.hasDeviceKey(entry.hostId)
    val routes = entry.confirmedRoutes(hasKey)
    val lanAvailable = hasLanNetwork(context)
    for (route in routes) {
        val origin = route.origin
        if (route.kind == "lan" && entry.advertised != null && !lanAvailable) continue
        val target = ConnectionTarget.parse(origin) ?: continue
        val host =
            (if (entry.advertised == null)
                resolveConnection(context, target, expected = entry.hostId)
            else inspectRoute(origin, entry.hostId, if (route.kind == "lan") 600 else 2500))
                ?: continue
        if (ensureSession(host, store)) return host
        if (reachable == null) reachable = host
    }
    return reachable
}

private fun gatewayRequest(
    origin: String,
    path: String,
    network: Network? = null,
): HttpURLConnection =
    URI(origin)
        .resolve(path)
        .toURL()
        .let { url ->
            (if (network != null) network.openConnection(url, Proxy.NO_PROXY)
            else if (url.protocol == "http") url.openConnection(Proxy.NO_PROXY)
            else url.openConnection())
                as HttpURLConnection
        }
        .apply {
            instanceFollowRedirects = false
            connectTimeout = 3500
            readTimeout = 4500
            if (origin.startsWith("https://"))
                CookieManager.getInstance()
                    .getCookie(origin)
                    ?.split(';')
                    ?.map(String::trim)
                    ?.firstOrNull { it.startsWith("CF_Authorization=") }
                    ?.let { setRequestProperty("Cookie", it) }
        }

internal fun sessionCookieName(origin: String): String {
    val uri = URI(origin)
    return if (uri.scheme == "https") "wingmate_public"
    else "wingmate_share_${uri.port.takeIf { it > 0 } ?: 80}"
}

private fun sessionRequest(origin: String, newCookie: String? = null): HttpURLConnection? {
    val expected = "${sessionCookieName(origin)}="
    val secure = origin.startsWith("https://")
    val fields =
        if (newCookie == null || secure)
            CookieManager.getInstance().getCookie(origin).orEmpty().split(';').map(String::trim)
        else emptyList()
    val session =
        if (newCookie != null) listOf(newCookie.substringBefore(';'))
        else fields.filter { it.startsWith(expected) }
    if (session.isEmpty()) return null
    val access = if (secure) fields.filter { it.startsWith("CF_Authorization=") } else emptyList()
    return gatewayRequest(origin, "/_wingmate/session").apply {
        setRequestProperty("Cookie", (session + access).joinToString("; "))
    }
}

internal fun hasSession(host: DiscoveredHost, newCookie: String? = null): Boolean = runCatching {
    val connection = sessionRequest(host.origin, newCookie) ?: return false
    return try {
        connection.setRequestProperty("X-Wingmate-Host-Id", host.identity.id)
        connection.responseCode == HttpURLConnection.HTTP_NO_CONTENT &&
            connection.getHeaderField("X-Wingmate-Host-Id") == host.identity.id
    } finally {
        connection.disconnect()
    }
}
    .getOrDefault(false)

internal enum class GatewayState {
    READY,
    OFFLINE,
    DENIED,
}

internal fun classifySession(status: Int, matchesHost: Boolean): GatewayState =
    when {
        status == 204 && matchesHost -> GatewayState.READY
        status >= 500 -> GatewayState.OFFLINE
        else -> GatewayState.DENIED
    }

internal fun gatewayState(context: Context, origin: String, hostId: String): GatewayState {
    if (origin.startsWith("http:")) {
        if (!hasLanNetwork(context)) return GatewayState.OFFLINE
        val identity = inspectConnection(origin, 1500) ?: return GatewayState.OFFLINE
        if (identity.id != hostId) return GatewayState.DENIED
    }
    val connection = sessionRequest(origin) ?: return GatewayState.DENIED
    return try {
        connection.setRequestProperty("X-Wingmate-Host-Id", hostId)
        val status = connection.responseCode
        classifySession(status, connection.getHeaderField("X-Wingmate-Host-Id") == hostId)
    } catch (_: IOException) {
        GatewayState.OFFLINE
    } finally {
        connection.disconnect()
    }
}

internal data class PasswordReply(
    val status: Int,
    val cookie: String?,
    val deviceKey: String? = null,
)

internal fun extractSessionCookie(
    headers: Map<out String?, List<String>>,
    origin: String,
): String? {
    val expected = "${sessionCookieName(origin)}="
    val raw =
        headers.entries
            .filter { it.key.equals("Set-Cookie", true) }
            .flatMap { it.value }
            .firstOrNull { it.startsWith(expected) } ?: return null
    val pair =
        raw.substringBefore(';').takeIf {
            it.removePrefix(expected).matches(Regex("[a-fA-F0-9-]{36}"))
        } ?: return null
    val maxAge =
        raw.split(';')
            .drop(1)
            .map(String::trim)
            .firstOrNull { it.startsWith("Max-Age=", ignoreCase = true) }
            ?.substringAfter('=')
            ?.toLongOrNull()
            ?.takeIf { it > 0 } ?: 2592000L
    return "$pair; Path=/; Max-Age=$maxAge; HttpOnly; SameSite=Strict" +
        (if (origin.startsWith("https://")) "; Secure" else "")
}

internal fun extractDeviceKeyHeader(headers: Map<out String?, List<String>>): String? =
    headers.entries
        .filter { it.key.equals("X-Wingmate-Device-Key", true) }
        .flatMap { it.value }
        .firstOrNull()
        ?.trim()
        ?.takeIf(::isValidDeviceKey)

private fun storeCookieSync(origin: String, cookie: String): Boolean {
    val cookies = CookieManager.getInstance()
    // Session exchange runs on a worker without the Looper required by the callback overload.
    cookies.setCookie(origin, cookie)
    val pair = cookie.substringBefore(';')
    if (cookies.getCookie(origin).orEmpty().split(';').none { it.trim() == pair }) return false
    cookies.flush()
    return true
}

internal fun ensureDeviceKey(
    origin: String,
    hostId: String,
    store: ConnectionStore,
): Boolean {
    if (store.hasDeviceKey(hostId)) return true
    val expected = "${sessionCookieName(origin)}="
    val fields =
        CookieManager.getInstance().getCookie(origin).orEmpty().split(';').map(String::trim)
    val session = fields.filter { it.startsWith(expected) }
    if (session.isEmpty()) return false
    val access =
        if (origin.startsWith("https://")) fields.filter { it.startsWith("CF_Authorization=") }
        else emptyList()
    return runCatching {
            val connection = gatewayRequest(origin, "/_wingmate/device-key")
            try {
                connection.requestMethod = "POST"
                connection.connectTimeout = 2500
                connection.readTimeout = 3000
                connection.setRequestProperty("Origin", origin)
                connection.setRequestProperty("Cookie", (session + access).joinToString("; "))
                connection.setRequestProperty("X-Wingmate-Host-Id", hostId)
                connection.setRequestProperty(
                    "X-Wingmate-Device",
                    "android:${store.deviceProof(hostId)}",
                )
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(0)
                connection.outputStream.close()
                if (connection.responseCode != HttpURLConnection.HTTP_OK) return false
                val body =
                    connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val key = JSONObject(body).optString("key").trim()
                if (!isValidDeviceKey(key)) return false
                store.storeDeviceKey(hostId, key)
                true
            } finally {
                connection.disconnect()
            }
        }
        .getOrDefault(false)
}

internal fun exchangeSession(host: DiscoveredHost, store: ConnectionStore): Boolean {
    val hostId = host.identity.id
    val secret = store.deviceKey(hostId) ?: return false
    val origin = host.origin
    val deviceHeader = "android:${store.deviceProof(hostId)}"
    return runCatching {
            val challengeConn = gatewayRequest(origin, "/_wingmate/session/challenge")
            val nonce =
                try {
                    challengeConn.requestMethod = "POST"
                    challengeConn.connectTimeout = if (host.isLan) 1200 else 3500
                    challengeConn.readTimeout = if (host.isLan) 1500 else 4000
                    challengeConn.setRequestProperty("Origin", origin)
                    challengeConn.setRequestProperty("X-Wingmate-Host-Id", hostId)
                    challengeConn.setRequestProperty("X-Wingmate-Device", deviceHeader)
                    challengeConn.doOutput = true
                    challengeConn.setFixedLengthStreamingMode(0)
                    challengeConn.outputStream.close()
                    if (challengeConn.responseCode != HttpURLConnection.HTTP_OK) return false
                    val body =
                        challengeConn.inputStream.bufferedReader(Charsets.UTF_8).use {
                            it.readText()
                        }
                    JSONObject(body).optString("nonce").takeIf { it.length == 36 } ?: return false
                } finally {
                    challengeConn.disconnect()
                }
            val proof = hmacSha256Hex(secret, "$hostId\n$origin\n$nonce")
            val payload =
                JSONObject()
                    .put("nonce", nonce)
                    .put("proof", proof)
                    .toString()
                    .toByteArray(Charsets.UTF_8)
            val exchangeConn = gatewayRequest(origin, "/_wingmate/session/exchange")
            try {
                exchangeConn.requestMethod = "POST"
                exchangeConn.connectTimeout = if (host.isLan) 1200 else 3500
                exchangeConn.readTimeout = if (host.isLan) 1500 else 4000
                exchangeConn.setRequestProperty("Origin", origin)
                exchangeConn.setRequestProperty("X-Wingmate-Host-Id", hostId)
                exchangeConn.setRequestProperty("X-Wingmate-Device", deviceHeader)
                exchangeConn.setRequestProperty("Content-Type", "application/json")
                exchangeConn.doOutput = true
                exchangeConn.setFixedLengthStreamingMode(payload.size)
                exchangeConn.outputStream.use { it.write(payload) }
                val status = exchangeConn.responseCode
                if (status == HttpURLConnection.HTTP_UNAUTHORIZED) {
                    store.deleteDeviceKey(hostId)
                    return false
                }
                if (status != HttpURLConnection.HTTP_NO_CONTENT) return false
                val cookie = extractSessionCookie(exchangeConn.headerFields, origin) ?: return false
                if (!hasSession(host, cookie)) return false
                storeCookieSync(origin, cookie)
            } finally {
                exchangeConn.disconnect()
            }
        }
        .getOrDefault(false)
}

internal fun ensureSession(host: DiscoveredHost, store: ConnectionStore): Boolean {
    if (hasSession(host)) {
        if (!store.hasDeviceKey(host.identity.id)) {
            ensureDeviceKey(host.origin, host.identity.id, store)
        }
        return true
    }
    return exchangeSession(host, store)
}

internal fun submitPairing(
    host: DiscoveredHost,
    secret: String,
    invite: Boolean,
    deviceProof: UUID,
): PasswordReply {
    val origin = host.origin
    val expectedHostId = host.identity.id
    val current = inspectConnection(origin) ?: return PasswordReply(0, null)
    if (current.id != expectedHostId) return PasswordReply(HttpURLConnection.HTTP_CONFLICT, null)
    val connection = gatewayRequest(origin, if (invite) "/?auth" else "/_wingmate/login")
    return try {
        val body = secret.toByteArray(Charsets.UTF_8)
        connection.readTimeout = 15_000
        connection.requestMethod = "POST"
        connection.setRequestProperty("Origin", origin)
        connection.setRequestProperty("X-Wingmate-Host-Id", expectedHostId)
        connection.setRequestProperty("X-Wingmate-Device", "android:$deviceProof")
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(body.size)
        connection.outputStream.use { it.write(body) }
        val status = connection.responseCode
        val cookie =
            if (status == HttpURLConnection.HTTP_NO_CONTENT) {
                extractSessionCookie(connection.headerFields, origin)
            } else null
        val deviceKey =
            if (status == HttpURLConnection.HTTP_NO_CONTENT) {
                extractDeviceKeyHeader(connection.headerFields)
            } else null
        PasswordReply(status, cookie, deviceKey)
    } finally {
        connection.disconnect()
    }
}

internal class NoLanNetwork : Exception()

private fun lanPorts(debug: Boolean) = if (debug) 8746..8749 else 8746..8748

internal fun isBareIpv4(input: String): Boolean {
    if (input.length !in 7..15) return false
    val octets = input.split('.')
    return octets.size == 4 &&
        octets.all { part ->
            val value = part.toIntOrNull()
            value != null && value in 0..255 && value.toString() == part
        }
}

internal fun privateIpv4(host: String): Boolean {
    val octets = host.split('.')
    val first = octets[0].toIntOrNull()
    val second = octets.getOrNull(1)?.toIntOrNull()
    return first == 10 ||
        (first == 100 && second != null && second in 64..127) ||
        (first == 172 && second != null && second in 16..31) ||
        (first == 192 && second == 168)
}

internal fun lanCandidates(ip: String, debug: Boolean, prefix: Int): Sequence<String> {
    val octets =
        ip.split('.').map {
            it.toLongOrNull()?.takeIf { octet -> octet in 0..255 } ?: return emptySequence()
        }
    if (octets.size != 4 || prefix !in 0..31) return emptySequence()
    val address = octets.fold(0L) { value, octet -> (value shl 8) or octet }
    val size = 1L shl (32 - prefix.coerceAtLeast(20))
    val first = address and (size - 1).inv()
    val edge = if (prefix == 31) 0 else 1
    val preferredBlock = (address - first) / 256
    val hosts =
        (0 until (size + 255) / 256)
            .sortedBy { abs(it - preferredBlock) }
            .asSequence()
            .flatMap { block ->
                (maxOf(first + edge, first + block * 256) until
                        minOf(first + size - edge, first + (block + 1) * 256))
                    .asSequence()
            }
            .filterNot { it == address }
            .map { value -> listOf(24, 16, 8, 0).joinToString(".") { "${(value shr it) and 255}" } }
    return lanPorts(debug).asSequence().flatMap { port -> hosts.map { "http://$it:$port" } }
}

internal fun discoverConnections(
    context: Context,
    history: List<SavedConnection>,
    historyOnly: Boolean,
    onFound: (DiscoveredHost) -> Unit = {},
): List<DiscoveredHost> {
    if (historyOnly) {
        return listOfNotNull(history.firstOrNull()?.let { resolveSavedConnection(context, it) })
    }
    val parallel = 128
    val workers = Executors.newFixedThreadPool(parallel)
    try {
        val historyAddresses =
            history.flatMap { it.origins }.filter { URI(it).scheme == "http" }.toSet()
        val known =
            workers.invokeAll(
                historyAddresses.map { origin ->
                    Callable {
                        inspectConnection(origin)?.let { identity ->
                            val host = DiscoveredHost(origin, identity)
                            host.copy(paired = hasSession(host)).also(onFound)
                        }
                    }
                },
                3,
                TimeUnit.SECONDS,
            )
        val found = known.mapNotNull { if (it.isCancelled) null else it.get() }.toMutableList()
        val foundOrigins = found.mapTo(mutableSetOf()) { it.origin }
        val networks =
            context.getSystemService(ConnectivityManager::class.java).lanAddresses().filter {
                it.kind == "wifi" || it.kind == "ethernet"
            }
        if (networks.isEmpty()) return found.ifEmpty { throw NoLanNetwork() }
        val debug = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        val subnets =
            ArrayDeque(
                networks.map { link ->
                    lanCandidates(link.address, debug, link.prefix)
                        .filterNot { it in foundOrigins }
                        .map { address -> link.network to address }
                        .iterator()
                },
            )
        val addresses = generateSequence {
            while (subnets.isNotEmpty()) {
                val subnet = subnets.removeFirst()
                if (subnet.hasNext()) {
                    subnets.addLast(subnet)
                    return@generateSequence subnet.next()
                }
            }
            null
        }
            .distinct()
            .withIndex()
            .iterator()
        val results = ExecutorCompletionService<IndexedValue<DiscoveredHost>?>(workers)
        fun probeNext() {
            val address = addresses.next()
            results.submit(
                Callable {
                    val (network, origin) = address.value
                    inspectConnection(origin, 400, network)?.let { identity ->
                        val host = DiscoveredHost(origin, identity)
                        IndexedValue(address.index, host.copy(paired = hasSession(host)))
                    }
                },
            )
        }
        var inFlight = 0
        while (inFlight < parallel && addresses.hasNext()) {
            probeNext()
            inFlight++
        }
        val discovered = mutableListOf<IndexedValue<DiscoveredHost>>()
        val started = System.nanoTime()
        val budget =
            TimeUnit.SECONDS.toNanos(
                if (networks.any { it.prefix < 24 }) 120 else 17L * networks.size.coerceAtMost(7),
            )
        while (inFlight > 0) {
            val remaining = budget - (System.nanoTime() - started)
            if (remaining <= 0) break
            val completed = results.poll(remaining, TimeUnit.NANOSECONDS) ?: break
            completed.get()?.let {
                discovered.add(it)
                onFound(it.value)
            }
            if (addresses.hasNext()) probeNext() else inFlight--
        }
        found.addAll(discovered.sortedBy { it.index }.map { it.value })
        return found
    } finally {
        workers.shutdownNow()
    }
}
