package dev.wingmate.mobile.settings

import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class AppUpdatesTest {
    @get:Rule val files = TemporaryFolder()

    @Test
    fun comparesStableTagsNumericallyAndRejectsPrereleases() {
        assertEquals("v1.10.0", newerReleaseTag(release("v1.10.0"), "1.9.9"))
        assertEquals("v1.10.0", newerReleaseTag(release("v1.10.0"), "1.10.0-rc.1"))
        assertNull(newerReleaseTag(release("v1.10.0"), "1.10.0+test-build"))
        assertNull(newerReleaseTag(release("v1.10.0"), "1.11.0"))
        assertNull(newerReleaseTag(release("v1.10.0-rc.1"), "1.9.9"))
        assertNull(newerReleaseTag(release("v1.10.0").put("prerelease", true), "1.9.9"))
    }

    @Test
    fun cachedFileMustStillHaveTheExpectedSize() {
        val offer = apkOffer(release("v1.10.0"), "v1.10.0", "dev.wingmate.mobile")
        val file = files.newFile(offer.cacheName)
        val ready = AppUpdates.State.Ready(offer, file)
        assertFalse(ready.hasDownload)
        file.writeBytes(ByteArray(offer.asset.size.toInt()))
        assertTrue(ready.hasDownload)
        file.delete()
        assertFalse(ready.hasDownload)
    }

    @Test
    fun selectsTheApkForTheRunningPackageAndRequiresADigest() {
        val release = release("v1.10.0")
        val remote = apkOffer(release, "v1.10.0", "dev.wingmate.mobile")
        val local = apkOffer(release, "v1.10.0", "dev.wingmate.mobile.local")
        assertEquals("wingmate-android-remote.apk", remote.asset.name)
        assertEquals("wingmate-android-local.apk", local.asset.name)
        assertEquals(1_500_000_000L, local.asset.size)
        assertEquals("a".repeat(64), local.asset.digest)
        assertEquals("${"a".repeat(64)}.apk", local.cacheName)
        release.getJSONArray("assets").getJSONObject(1).put("digest", "sha256:${"C".repeat(64)}")
        assertEquals(
            "${"c".repeat(64)}.apk",
            apkOffer(release, "v1.10.0", "dev.wingmate.mobile.local").cacheName,
        )
        release.getJSONArray("assets").getJSONObject(1).put("digest", "sha256:invalid")
        assertThrows(IOException::class.java) {
            apkOffer(release, "v1.10.0", "dev.wingmate.mobile.local")
        }
    }

    private fun release(tag: String): JSONObject =
        JSONObject()
            .put("tag_name", tag)
            .put(
                "assets",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("name", "wingmate-android-remote.apk")
                            .put("size", 40L)
                            .put("digest", "sha256:${"B".repeat(64)}"),
                    )
                    .put(
                        JSONObject()
                            .put("name", "wingmate-android-local.apk")
                            .put("size", 1_500_000_000L)
                            .put("digest", "sha256:${"A".repeat(64)}"),
                    ),
            )
}
