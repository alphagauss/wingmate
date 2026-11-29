package dev.wingmate.mobile.settings

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.core.content.pm.PackageInfoCompat
import dev.wingmate.mobile.release.WingmateRelease
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal data class ApkOffer(val tag: String, val asset: WingmateRelease.Asset) {
    val cacheName: String
        get() = "${asset.digest}.apk"
}

internal object AppUpdates {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow<State>(State.Idle)
    val state = mutableState.asStateFlow()
    private var promptFor: File? = null

    sealed interface State {
        data object Idle : State

        data object Checking : State

        data object Current : State

        data class Available(val offer: ApkOffer) : State

        data class Downloading(val received: Long, val total: Long, val bytesPerSecond: Long) :
            State

        data object Verifying : State

        data class Ready(val offer: ApkOffer, val apk: File) : State {
            val hasDownload: Boolean
                get() = apk.isFile && apk.length() == offer.asset.size
        }

        data class Unavailable(val tag: String) : State

        data class Failed(val label: String) : State
    }

    fun check(context: Context) {
        if (busy()) return
        val app = context.applicationContext
        promptFor = null
        mutableState.value = State.Checking
        run("appUpdate.checkFailed") {
            val directory = cacheDirectory(app)
            File(directory, PARTIAL).delete()
            val release = WingmateRelease.latest()
            val tag =
                newerReleaseTag(
                    release,
                    app.packageManager.getPackageInfo(app.packageName, 0).versionName.orEmpty(),
                )
            mutableState.value =
                if (tag == null) {
                    cleanCache(directory)
                    State.Current
                } else {
                    val offer = runCatching { apkOffer(release, tag, app.packageName) }.getOrNull()
                    if (offer != null) State.Available(offer) else State.Unavailable(tag)
                }
        }
    }

    fun download(context: Context, offer: ApkOffer) {
        if (mutableState.value != State.Available(offer)) return
        val app = context.applicationContext
        mutableState.value = State.Downloading(0, offer.asset.size, 0)
        run("appUpdate.downloadFailed") {
            val release = WingmateRelease.latest()
            if (
                WingmateRelease.tag(release) != offer.tag ||
                    apkOffer(release, offer.tag, app.packageName) != offer
            ) {
                throw UpdateError("appUpdate.releaseChanged")
            }
            val directory = cacheDirectory(app)
            val apk = File(directory, offer.cacheName)
            val part = File(directory, PARTIAL)
            check(directory.isDirectory || directory.mkdirs())
            cleanCache(directory, keep = apk)
            val coroutine = currentCoroutineContext()
            val check = { coroutine.ensureActive() }
            try {
                if (
                    !apk.isFile ||
                        apk.length() != offer.asset.size ||
                        digest(apk, offer, check) != offer.asset.digest
                ) {
                    val hash = MessageDigest.getInstance("SHA-256")
                    var previous = 0L
                    var last = SystemClock.elapsedRealtime()
                    WingmateRelease.download(offer.tag, offer.asset.name).use { input ->
                        part.outputStream().use { output ->
                            WingmateRelease.copy(
                                input,
                                offer.asset.size,
                                check,
                                { received ->
                                    val now = SystemClock.elapsedRealtime()
                                    val elapsed = now - last
                                    if (elapsed >= 400 || received == offer.asset.size) {
                                        val speed =
                                            (received - previous) * 1000 / elapsed.coerceAtLeast(1)
                                        mutableState.value =
                                            State.Downloading(received, offer.asset.size, speed)
                                        last = now
                                        previous = received
                                    }
                                },
                            ) { bytes, count ->
                                output.write(bytes, 0, count)
                                hash.update(bytes, 0, count)
                            }
                        }
                    }
                    if (hash.hexDigest() != offer.asset.digest)
                        throw UpdateError("appUpdate.invalidApk")
                    if (!part.renameTo(apk)) throw IOException("Cannot publish the downloaded APK")
                }
                mutableState.value = State.Verifying
                verify(apk, offer, app)
            } catch (failure: UpdateError) {
                apk.delete()
                throw failure
            } finally {
                part.delete()
            }
            withContext(Dispatchers.Main.immediate) {
                promptFor = apk
                mutableState.value = State.Ready(offer, apk)
            }
        }
    }

    fun consumePrompt(apk: File): Boolean {
        if (promptFor != apk) return false
        promptFor = null
        return true
    }

    fun recoverMissingDownload(update: State.Ready) {
        if (mutableState.value != update) return
        promptFor = null
        mutableState.value = State.Available(update.offer)
    }

    private fun busy() =
        when (mutableState.value) {
            State.Checking,
            is State.Downloading,
            State.Verifying -> true
            else -> false
        }

    private fun run(defaultError: String, action: suspend () -> Unit) {
        scope.launch {
            try {
                withContext(Dispatchers.IO) { action() }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                mutableState.value = State.Failed((failure as? UpdateError)?.label ?: defaultError)
            }
        }
    }

    private const val PARTIAL = "update.part"

    private fun cacheDirectory(context: Context) = File(context.cacheDir, "app-update")

    private fun cleanCache(directory: File, keep: File? = null) {
        for (file in directory.listFiles().orEmpty()) {
            if (file != keep && file.isFile) file.delete()
        }
    }

    private fun digest(file: File, offer: ApkOffer, check: () -> Unit): String {
        val hash = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            WingmateRelease.copy(input, offer.asset.size, check, {}) { bytes, count ->
                hash.update(bytes, 0, count)
            }
        }
        return hash.hexDigest()
    }

    private fun MessageDigest.hexDigest() = digest().joinToString("") { "%02x".format(it) }

    @Suppress("DEPRECATION")
    private fun verify(apk: File, offer: ApkOffer, context: Context) {
        val flags =
            if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
            else PackageManager.GET_SIGNATURES
        val pm = context.packageManager
        val current = pm.getPackageInfo(context.packageName, flags)
        val candidate = pm.getPackageArchiveInfo(apk.absolutePath, flags)
        if (
            candidate == null ||
                candidate.packageName != current.packageName ||
                candidate.versionName != offer.tag.removePrefix("v") ||
                PackageInfoCompat.getLongVersionCode(candidate) <=
                    PackageInfoCompat.getLongVersionCode(current)
        )
            throw UpdateError("appUpdate.invalidApk")
        val currentSigners = signers(current)
        if (currentSigners.isEmpty() || signers(candidate) != currentSigners)
            throw UpdateError("appUpdate.signerMismatch")
    }

    @Suppress("DEPRECATION")
    private fun signers(info: PackageInfo) =
        if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners.orEmpty().toSet()
        else info.signatures.orEmpty().toSet()

    private class UpdateError(val label: String) : IOException(label)
}

private val stableVersion = Regex("(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)")

internal fun newerReleaseTag(release: JSONObject, installed: String): String? {
    val tag = WingmateRelease.tag(release)
    if (release.optBoolean("draft") || release.optBoolean("prerelease")) return null
    val next = stableVersion.matchEntire(tag.removePrefix("v"))?.groupValues?.drop(1) ?: return null
    val current =
        stableVersion
            .matchEntire(installed.substringBefore('-').substringBefore('+'))
            ?.groupValues
            ?.drop(1) ?: throw IOException("Invalid installed Wingmate version")
    for ((new, old) in next.zip(current)) {
        val comparison = new.length.compareTo(old.length).takeIf { it != 0 } ?: new.compareTo(old)
        if (comparison != 0) return tag.takeIf { comparison > 0 }
    }
    return tag.takeIf { installed.substringBefore('+').contains('-') }
}

internal fun apkOffer(release: JSONObject, tag: String, packageName: String): ApkOffer {
    val asset =
        when (packageName) {
            "dev.wingmate.mobile" -> "wingmate-android-remote.apk"
            "dev.wingmate.mobile.local" -> "wingmate-android-local.apk"
            else -> throw IOException("Unknown Wingmate application package")
        }
    return ApkOffer(tag, WingmateRelease.asset(release, asset))
}
