package dev.wingmate.mobile.ssh

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RemoteInstallTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun replacesOneCachedPackageAndReusesItAcrossTargets() {
        val directory = folder.root
        val cancellation = SshCancellation()
        val cache = cache(directory)
        var downloads = 0
        fun install(content: String): String =
            cache.use(
                offer(content),
                cancellation,
                {},
                {
                    downloads++
                    content.byteInputStream()
                },
                File::readText,
            )
        File(directory, "$ASSET.part").writeText("interrupted")
        assertEquals("old", install("old"))
        assertEquals("new", install("new"))
        assertEquals("new", install("new"))
        assertEquals(2, downloads)
        assertEquals(listOf(ASSET), directory.list()?.toList())
    }

    @Test
    fun removesCancelledOrInvalidDownloadsAndKeepsThePreviousPackage() {
        val directory = folder.root
        val cache = cache(directory)
        cache.use(offer("old"), SshCancellation(), {}, { "old".byteInputStream() }) {}
        val cancelled = SshCancellation()
        assertThrows(CancellationException::class.java) {
            cache.use(
                offer("new"),
                cancelled,
                { if (it > 0) cancelled.cancel() },
                { "new".byteInputStream() },
            ) {}
        }
        assertThrows(IOException::class.java) {
            cache.use(offer("new"), SshCancellation(), {}, { "bad".byteInputStream() }) {}
        }
        assertEquals(listOf(ASSET), directory.list()?.toList())
        assertEquals("old", File(directory, ASSET).readText())
    }

    @Test
    fun rejectsInvalidAssetsBeforeDownloading() {
        val item =
            JSONObject()
                .put("name", ASSET)
                .put("size", 10)
                .put("digest", "sha256:${"a".repeat(64)}")
        val metadata = JSONObject().put("tag_name", "v0.5.0").put("assets", JSONArray(listOf(item)))
        assertEquals(10L, parseLinuxRelease(metadata).size)
        item.put("size", 512L * 1024 * 1024 + 1)
        assertThrows(IOException::class.java) { parseLinuxRelease(metadata) }
        item.put("size", 10).put("digest", "invalid")
        assertThrows(IOException::class.java) { parseLinuxRelease(metadata) }
    }

    private fun cache(directory: File) =
        InstallCache(directory) { source, target ->
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
        }

    private fun offer(content: String): LinuxReleaseOffer {
        val bytes = content.toByteArray()
        val digest =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") {
                "%02x".format(it)
            }
        return LinuxReleaseOffer("v0.5.0", bytes.size.toLong(), digest)
    }
}
