package dev.wingmate.mobile.runtime

import android.content.Context
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.LiveData
import androidx.lifecycle.MutableLiveData
import dev.wingmate.mobile.network.lanAddresses
import java.io.File
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

object LocalShare {
    data class Endpoint(val address: String, val name: String, val kind: String)

    data class Pairing(val links: List<String>, val code: String? = null)

    data class Status(
        val ready: Boolean = false,
        val enabled: Boolean = false,
        val endpoints: List<Endpoint> = emptyList(),
        val error: String? = null,
    )

    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val current = MutableLiveData(Status())
    val status: LiveData<Status> = current
    private var running = false
    private val library by lazy { System.loadLibrary("wingmate_service") }

    private external fun nativeCall(request: String): String

    private external fun nativeClose()

    private fun interfaces(context: Context): JSONArray =
        JSONArray(
            context.getSystemService(ConnectivityManager::class.java).lanAddresses().map {
                JSONObject().put("address", it.address).put("name", it.name).put("kind", it.kind)
            },
        )

    internal fun start(context: Context, ready: RuntimeStatus.Ready) {
        worker.execute {
            val login =
                Uri.parse(ready.address)
                    .buildUpon()
                    .path("/")
                    .appendQueryParameter("token", ready.token)
                    .build()
            val request =
                JSONObject()
                    .put("action", "start")
                    .put("home", File(context.filesDir, "share").absolutePath)
                    .put("name", Build.MODEL)
                    .put("login_url", login.toString())
                    .put("interfaces", interfaces(context))
            running = call(request) != null
        }
    }

    internal fun updateNetworks(context: Context) {
        worker.execute {
            if (running)
                call(JSONObject().put("action", "networks").put("interfaces", interfaces(context)))
        }
    }

    internal fun stop() {
        worker.execute {
            if (running) nativeClose()
            running = false
            current.postValue(Status())
        }
    }

    fun setEnabled(enabled: Boolean) {
        worker.execute {
            if (running) call(JSONObject().put("action", if (enabled) "enable" else "disable"))
        }
    }

    fun pair(onPairing: (Pairing) -> Unit) {
        worker.execute {
            if (!running) return@execute
            val reply = call(JSONObject().put("action", "pair")) ?: return@execute
            val urls = reply.optJSONArray("pairing_urls") ?: return@execute
            val links = (0 until urls.length()).map(urls::getString)
            val code =
                reply.optString("pairing_code").takeIf {
                    it.isNotBlank() && !reply.isNull("pairing_code")
                }
            main.post { onPairing(Pairing(links, code)) }
        }
    }

    private fun call(request: JSONObject): JSONObject? = runCatching {
        library
        val reply = JSONObject(nativeCall(request.toString()))
        val status = reply.optJSONObject("status") ?: error(reply.getString("error"))
        val addresses = status.getJSONArray("lan_endpoints")
        val endpoints =
            (0 until addresses.length()).map { index ->
                val entry = addresses.getJSONObject(index)
                Endpoint(
                    entry.getString("address"),
                    entry.getString("name"),
                    entry.getString("kind"),
                )
            }
        current.postValue(
            Status(
                true,
                status.getBoolean("lan_enabled"),
                endpoints,
                status.optString("web_error").takeIf { !status.isNull("web_error") },
            ),
        )
        status
    }
        .getOrElse { error ->
            current.postValue(
                (current.value ?: Status()).copy(
                    error = error.message ?: error.javaClass.simpleName,
                ),
            )
            null
        }
}
