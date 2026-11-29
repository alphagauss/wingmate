package dev.wingmate.mobile.release

import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.URL
import java.util.Locale
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

object WingmateRelease {
    private const val REPO = "alphagauss/wingmate"
    private const val MAX_ASSET_SIZE = 2L * 1024 * 1024 * 1024
    private val validTag = Regex("v[a-zA-Z0-9._-]{0,63}")
    private val validName = Regex("[a-zA-Z0-9._-]+")
    private val sha256 = Regex("[0-9a-fA-F]{64}")

    data class Asset(val name: String, val size: Long, val digest: String)

    fun latest(check: () -> Unit = {}): JSONObject =
        open("https://api.github.com/repos/$REPO/releases/latest").use { input ->
            val text = StringBuilder()
            val reader = input.reader()
            val buffer = CharArray(8192)
            while (true) {
                check()
                val count = reader.read(buffer)
                if (count == -1) break
                if (text.length + count > 4 * 1024 * 1024)
                    throw IOException("Invalid release metadata size")
                text.append(buffer, 0, count)
            }
            JSONObject(text.toString())
        }

    fun tag(release: JSONObject): String =
        release.getString("tag_name").also {
            if (!it.matches(validTag)) throw IOException("Invalid release version")
        }

    fun asset(release: JSONObject, name: String, maxSize: Long = MAX_ASSET_SIZE): Asset {
        val assets = release.getJSONArray("assets")
        for (index in 0 until assets.length()) {
            val asset = assets.getJSONObject(index)
            if (asset.optString("name") != name) continue
            val hash = asset.getString("digest")
            val size = asset.getLong("size")
            if (
                !hash.startsWith("sha256:") ||
                    !hash.substring(7).matches(sha256) ||
                    size !in 1..maxSize
            )
                throw IOException("Invalid Wingmate release asset")
            return Asset(name, size, hash.substring(7).lowercase(Locale.ROOT))
        }
        throw IOException("Wingmate release asset was not found: $name")
    }

    fun page(tag: String): String = "https://github.com/$REPO/releases/tag/$tag"

    fun download(tag: String, name: String): InputStream {
        require(tag.matches(validTag) && name.matches(validName))
        return open("https://github.com/$REPO/releases/download/$tag/$name")
    }

    fun copy(
        input: InputStream,
        size: Long,
        check: () -> Unit,
        progress: (Long) -> Unit,
        write: (ByteArray, Int) -> Unit,
    ) {
        val bytes = ByteArray(128 * 1024)
        var total = 0L
        while (true) {
            check()
            val count = input.read(bytes)
            if (count < 0) break
            total += count
            if (total > size) throw IOException("Wingmate package exceeded the expected size")
            write(bytes, count)
            progress(total)
        }
        if (total != size) throw IOException("Wingmate package size mismatch")
    }

    private fun open(initial: String): InputStream {
        var url = URL(initial)
        repeat(5) {
            val connection = url.openConnection() as HttpsURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 12_000
                connection.readTimeout = 20_000
                connection.setRequestProperty("User-Agent", "wingmate-android")
                val status = connection.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    val location =
                        connection.getHeaderField("Location")
                            ?: throw IOException("Missing Wingmate download redirect")
                    url = URL(url, location)
                    if (url.protocol != "https")
                        throw IOException("Invalid Wingmate download redirect")
                    connection.disconnect()
                } else {
                    if (status != 200) throw IOException("Wingmate download failed ($status)")
                    return object : FilterInputStream(connection.inputStream) {
                        override fun close() {
                            try {
                                super.close()
                            } finally {
                                connection.disconnect()
                            }
                        }
                    }
                }
            } catch (failure: Exception) {
                connection.disconnect()
                throw failure
            }
        }
        throw IOException("Too many Wingmate download redirects")
    }
}
