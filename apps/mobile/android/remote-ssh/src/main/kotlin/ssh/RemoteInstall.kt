package dev.wingmate.mobile.ssh

import android.system.Os
import com.jcraft.jsch.ChannelSftp
import java.io.File
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import org.json.JSONObject

private const val REPO = "alphagauss/wingmate"
private const val MAX_ASSET_SIZE = 512L * 1024 * 1024
private val sha256 = Regex("[0-9a-fA-F]{64}")
private val stagedPath =
    Regex("/(?:[^\\p{Cntrl}]+/)?\\.wingmate/downloads/\\.android-part\\.[a-zA-Z0-9]{10}")

@ConsistentCopyVisibility
data class LinuxReleaseOffer
internal constructor(val tag: String, val size: Long, val digest: String) {
    val path
        get() = "~/.wingmate/downloads/$ASSET"

    internal fun download() = open("https://github.com/$REPO/releases/download/$tag/$ASSET")
}

enum class InstallStage {
    DOWNLOAD,
    TRANSFER,
}

class UnsupportedInstallTarget : IOException("Automatic installation requires Linux x64")

class ReleaseChanged : IOException("The official release changed")

class RemoteInstall(
    private val ssh: SshSession,
    cacheDir: File,
    private val cancel: SshCancellation,
) {
    private val cache =
        InstallCache(File(cacheDir, "remote-install")) { part, file ->
            Os.rename(part.absolutePath, file.absolutePath)
        }

    fun offer(): LinuxReleaseOffer {
        cancel.check()
        if (run("uname -sm").lineSequence().lastOrNull() != "Linux x86_64")
            throw UnsupportedInstallTarget()
        val json =
            open("https://api.github.com/repos/$REPO/releases/latest").use { input ->
                val text = StringBuilder()
                val reader = input.reader()
                val buffer = CharArray(8192)
                while (true) {
                    cancel.check()
                    val count = reader.read(buffer)
                    if (count == -1) break
                    if (text.length + count > 4 * 1024 * 1024)
                        throw IOException("Invalid release metadata size")
                    text.append(buffer, 0, count)
                }
                JSONObject(text.toString())
            }
        return parseLinuxRelease(json)
    }

    fun install(
        approved: LinuxReleaseOffer,
        progress: (InstallStage, Long, Long) -> Unit,
        beginPublish: () -> Unit,
        endPublish: () -> Unit,
    ) {
        if (offer() != approved) throw ReleaseChanged()
        cache.use(
            approved,
            cancel,
            { progress(InstallStage.DOWNLOAD, it, approved.size) },
            approved::download,
        ) { file ->
            val staged =
                run(
                        """
                        umask 077
                        base="${'$'}HOME/.wingmate/downloads"
                        mkdir -p -- "${'$'}base" || exit
                        find "${'$'}base" -maxdepth 1 -type f -name '.android-part.??????????' -mmin +1440 -delete || exit
                        mktemp "${'$'}base/.android-part.XXXXXXXXXX"
                        """
                            .trimIndent(),
                    )
                    .lineSequence()
                    .last()
            if (!staged.matches(stagedPath)) throw IOException("Invalid remote staging path")
            try {
                transfer(file, staged, approved.size) {
                    progress(InstallStage.TRANSFER, it, approved.size)
                }
                beginPublish()
                try {
                    publish(staged, approved.digest)
                } finally {
                    endPublish()
                }
            } finally {
                runCatching { ssh.exec("rm -f -- ${shellQuote(staged)}", 15) }
            }
        }
    }

    internal fun transfer(file: File, staged: String, size: Long, progress: (Long) -> Unit) {
        cancel.check()
        val channel = ssh.session.openChannel("sftp") as ChannelSftp
        try {
            withSshDeadline(channel::disconnect, 900) {
                channel.connect(10_000)
                channel.put(staged, ChannelSftp.OVERWRITE).use { output ->
                    file.inputStream().use { input ->
                        progress(0)
                        copyAsset(input, size, cancel, progress) { bytes, count ->
                            output.write(bytes, 0, count)
                        }
                    }
                }
            }
        } finally {
            channel.disconnect()
        }
    }

    private fun publish(staged: String, digest: String) {
        val base = staged.substringBeforeLast('/')
        run(
            """
            base=${shellQuote(base)}
            staged=${shellQuote(staged)}
            expected=${shellQuote(digest)}
            actual=${'$'}(sha256sum < "${'$'}staged") || exit
            case "${'$'}actual" in
                "${'$'}expected "*) ;;
                *) exit 45 ;;
            esac
            chmod 700 "${'$'}staged" || exit
            (
                flock -x 9 || exit
                launcher="${'$'}base/$ASSET"
                mv -fT -- "${'$'}staged" "${'$'}launcher" || exit
                "${'$'}launcher" install >/dev/null || exit
                legacy="${'$'}HOME/.wingmate/remote-install"
                if [ -d "${'$'}legacy" ] && [ ! -L "${'$'}legacy" ] &&
                   [ -f "${'$'}legacy/wingmate" ] && [ -x "${'$'}legacy/wingmate" ] &&
                   [ ! -L "${'$'}legacy/wingmate" ]; then
                    rm -f -- "${'$'}legacy/wingmate" && rmdir -- "${'$'}legacy" 2>/dev/null || :
                fi
            ) 9>"${'$'}base/.wingmate-install.lock"
        """
                .trimIndent(),
            90,
        )
    }

    private fun run(command: String, seconds: Long = 15): String {
        val result = ssh.exec(command, seconds)
        if (result.exitCode != 0)
            throw IOException("Remote installation command failed (${result.exitCode})")
        return result.stdout.trimEnd()
    }
}

internal fun parseLinuxRelease(source: JSONObject): LinuxReleaseOffer {
    val tag = source.getString("tag_name")
    if (!tag.matches(Regex("v[a-zA-Z0-9._-]{0,63}"))) throw IOException("Invalid release version")
    val assets = source.getJSONArray("assets")
    for (index in 0 until assets.length()) {
        val asset = assets.getJSONObject(index)
        if (asset.optString("name") != ASSET) continue
        val hash = asset.getString("digest")
        val size = asset.getLong("size")
        if (
            !hash.startsWith("sha256:") ||
                !hash.removePrefix("sha256:").matches(sha256) ||
                size !in 1..MAX_ASSET_SIZE
        ) {
            throw IOException("Invalid Wingmate release asset")
        }
        return LinuxReleaseOffer(tag, size, hash.removePrefix("sha256:").lowercase())
    }
    throw IOException("Linux x64 Wingmate release asset was not found")
}

internal class InstallCache(
    private val directory: File,
    private val replace: (File, File) -> Unit,
) {
    fun <T> use(
        offer: LinuxReleaseOffer,
        cancel: SshCancellation,
        progress: (Long) -> Unit,
        fetch: () -> InputStream,
        use: (File) -> T,
    ): T =
        synchronized(lock) {
            cancel.check()
            val file = File(directory, ASSET)
            val part = File(directory, "$ASSET.part")
            check(directory.isDirectory || directory.mkdirs()) { "Cannot create the package cache" }
            check(!part.exists() || part.delete()) { "Cannot clear the partial download" }
            if (file.isFile && file.length() == offer.size) {
                val valid =
                    try {
                        val hash = MessageDigest.getInstance("SHA-256")
                        file.inputStream().use { input ->
                            copyAsset(input, offer.size, cancel, {}) { bytes, count ->
                                hash.update(bytes, 0, count)
                            }
                            hash.digest().hex() == offer.digest
                        }
                    } catch (_: IOException) {
                        false
                    }
                if (valid) return@synchronized use(file)
            }
            val hash = MessageDigest.getInstance("SHA-256")
            try {
                fetch().use { input ->
                    part.outputStream().use { output ->
                        progress(0)
                        copyAsset(input, offer.size, cancel, progress) { bytes, count ->
                            hash.update(bytes, 0, count)
                            output.write(bytes, 0, count)
                        }
                        output.fd.sync()
                    }
                }
                if (hash.digest().hex() != offer.digest)
                    throw IOException("Wingmate package SHA-256 mismatch")
                cancel.check()
                replace(part, file)
            } finally {
                part.delete()
            }
            use(file)
        }

    companion object {
        private val lock = Any()
    }
}

private fun copyAsset(
    input: InputStream,
    size: Long,
    cancel: SshCancellation,
    progress: (Long) -> Unit,
    write: (ByteArray, Int) -> Unit,
) {
    val bytes = ByteArray(128 * 1024)
    var total = 0L
    while (true) {
        cancel.check()
        val count = input.read(bytes)
        if (count < 0) break
        total += count
        if (total > size) throw IOException("Wingmate package exceeded the expected size")
        write(bytes, count)
        progress(total)
    }
    if (total != size) throw IOException("Wingmate package size mismatch")
}

private fun ByteArray.hex(): String = joinToString("") { "%02x".format(Locale.ROOT, it) }

private fun open(url: String): InputStream {
    val connection = URL(url).openConnection() as javax.net.ssl.HttpsURLConnection
    try {
        connection.connectTimeout = 12_000
        connection.readTimeout = 20_000
        connection.setRequestProperty("User-Agent", "wingmate-android")
        if (connection.responseCode != 200)
            throw IOException("Wingmate download failed (${connection.responseCode})")
        return object : FilterInputStream(connection.inputStream) {
            override fun close() {
                try {
                    super.close()
                } finally {
                    connection.disconnect()
                }
            }
        }
    } catch (failure: Exception) {
        connection.disconnect()
        throw failure
    }
}
