package dev.wingmate.mobile.remote

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import dev.wingmate.mobile.ssh.SshCredential
import dev.wingmate.mobile.ssh.SshTarget
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.io.encoding.Base64
import org.json.JSONArray
import org.json.JSONObject

internal data class SshProfile(
    val id: String,
    val target: SshTarget,
    val label: String,
    val privateKey: Boolean,
    val hostId: String?,
    val hasSecret: Boolean,
    val paired: Boolean = false,
) {
    val name
        get() = label.ifBlank { target.address }
}

internal class SshProfiles(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "ssh-profiles.json"))

    fun entries(): List<SshProfile> = synchronized(lock) { read().profiles().map { it.profile() } }

    fun fingerprint(target: SshTarget): String? =
        synchronized(lock) {
            read().getJSONObject("hosts").optString(target.authority).ifBlank { null }
        }

    fun credential(profile: SshProfile, override: String?, key: ByteArray?): SshCredential? =
        synchronized(lock) {
            val encrypted =
                read()
                    .profiles()
                    .find { it.getString("id") == profile.id }
                    ?.optString("secret")
                    .orEmpty()
            val stored =
                encrypted
                    .takeIf { it.isNotBlank() }
                    ?.let {
                        runCatching {
                            JSONObject(
                                decrypt(profile.id, "secret", it).toString(Charsets.UTF_8),
                            )
                        }
                            .getOrNull()
                    }
            val input = override ?: stored?.optString("text")?.ifEmpty { null }
            if (profile.privateKey) {
                val bytes =
                    key
                        ?: stored
                            ?.optString("key")
                            ?.takeIf { it.isNotBlank() }
                            ?.let { Base64.decode(it) }
                bytes?.let { SshCredential.PrivateKey(it, input?.ifEmpty { null }) }
            } else input?.takeIf { it.isNotEmpty() }?.let { SshCredential.Password(it) }
        }

    fun token(profile: SshProfile): String? =
        synchronized(lock) {
            read()
                .profiles()
                .find { it.getString("id") == profile.id }
                ?.optString("token")
                ?.takeIf { it.isNotBlank() }
                ?.let {
                    runCatching { decrypt(profile.id, "token", it).toString(Charsets.UTF_8) }
                        .getOrNull()
                }
        }

    fun record(
        profile: SshProfile,
        fingerprint: String,
        hostId: String?,
        token: String,
        credential: SshCredential,
        remember: Boolean,
    ): SshProfile =
        synchronized(lock) {
            val data = read()
            val hosts = data.getJSONObject("hosts")
            val trusted = hosts.optString(profile.target.authority)
            require(trusted.isEmpty() || trusted == fingerprint) {
                "SSH server fingerprint changed"
            }
            hosts.put(profile.target.authority, fingerprint)
            val stored =
                when (credential) {
                    is SshCredential.Password ->
                        JSONObject().put("text", credential.value).takeIf { remember }
                    is SshCredential.PrivateKey ->
                        JSONObject()
                            .put("key", Base64.encode(credential.bytes))
                            .put("text", credential.passphrase.takeIf { remember })
                }
            val updated = profile.copy(hostId = hostId, hasSecret = stored != null, paired = true)
            val row = updated.json().put("token", encrypt(profile.id, "token", token.toByteArray()))
            if (stored != null)
                row.put("secret", encrypt(profile.id, "secret", stored.toString().toByteArray()))
            val rows = data.profiles().filterNot { it.getString("id") == profile.id }
            data.put("profiles", JSONArray((listOf(row) + rows).take(20)))
            write(data)
            updated
        }

    fun save(profile: SshProfile, prior: SshProfile) =
        synchronized(lock) {
            val data = read()
            val rows = data.profiles()
            val matching = rows.firstOrNull { it.getString("id") == prior.id }
            require(matching != null && matching.profile() == prior) { "SSH profile changed" }
            require(
                rows.none {
                    it.getString("id") != prior.id &&
                        sameAccount(it.profile().target, profile.target)
                },
            ) {
                "SSH account is already saved"
            }
            val keepSession = profile.target == prior.target
            val row = profile.copy(hostId = prior.hostId.takeIf { keepSession }).json()
            if (keepSession) row.put("token", matching.opt("token"))
            if (
                sameAccount(profile.target, prior.target) && profile.privateKey == prior.privateKey
            ) {
                row.put("secret", matching.opt("secret"))
            }
            data.put("profiles", JSONArray(rows.map { if (it === matching) row else it }))
            write(data)
        }

    fun remove(id: String) {
        synchronized(lock) {
            val data = read()
            data.put("profiles", JSONArray(data.profiles().filterNot { it.getString("id") == id }))
            write(data)
        }
    }

    private fun read(): JSONObject =
        try {
            JSONObject(file.readFully().toString(Charsets.UTF_8))
        } catch (_: FileNotFoundException) {
            JSONObject().put("hosts", JSONObject()).put("profiles", JSONArray())
        }

    private fun write(data: JSONObject) {
        val stream = file.startWrite()
        try {
            stream.write(data.toString().toByteArray())
            file.finishWrite(stream)
        } catch (failure: Exception) {
            file.failWrite(stream)
            throw failure
        }
    }

    private fun encrypt(id: String, kind: String, bytes: ByteArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey(create = true))
        cipher.updateAAD("$id/$kind".toByteArray())
        return Base64.encode(cipher.iv + cipher.doFinal(bytes))
    }

    private fun decrypt(id: String, kind: String, value: String): ByteArray {
        val bytes = Base64.decode(value)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            secretKey(create = false),
            GCMParameterSpec(128, bytes, 0, 12),
        )
        cipher.updateAAD("$id/$kind".toByteArray())
        return cipher.doFinal(bytes, 12, bytes.size - 12)
    }

    private fun secretKey(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let {
            return it
        }
        check(create) { "SSH credential key is unavailable" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(
                    KeyGenParameterSpec.Builder(
                            KEY_ALIAS,
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build(),
                )
            }
            .generateKey()
    }

    private fun JSONObject.profiles(): List<JSONObject> =
        getJSONArray("profiles").let { array ->
            List(array.length(), array::getJSONObject)
        }

    private fun JSONObject.profile() =
        SshProfile(
            getString("id"),
            SshTarget.parse(
                getString("host"),
                getInt("port"),
                getString("user"),
                optString("executable"),
            ),
            optString("label"),
            getBoolean("privateKey"),
            optString("hostId").ifBlank { null },
            has("secret"),
            has("token"),
        )

    private fun SshProfile.json() =
        JSONObject()
            .put("id", id)
            .put("host", target.host)
            .put("port", target.port)
            .put("user", target.username)
            .put("executable", target.executable)
            .put("label", label)
            .put("privateKey", privateKey)
            .put("hostId", hostId)

    companion object {
        private val lock = Any()
        private const val KEY_ALIAS = "wingmate-ssh-credentials"

        fun newProfile(target: SshTarget, label: String, privateKey: Boolean) =
            SshProfile(UUID.randomUUID().toString(), target, label, privateKey, null, false)

        fun sameAccount(first: SshTarget, second: SshTarget): Boolean =
            first.authority == second.authority && first.username == second.username
    }
}
