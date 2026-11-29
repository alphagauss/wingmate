package dev.wingmate.mobile.ssh

import java.io.IOException
import java.net.URI
import org.json.JSONObject

private const val MARKER = "__wingmate_connect_info__"
internal const val ASSET = "wingmate-linux-x64"

class MissingWingmate : IOException("Wingmate executable was not found")

class WingmateGateway(private val exec: (String, Long) -> SshCommandResult) {
    constructor(session: SshSession) : this(session::exec)

    data class Address(val port: Int, val pairingCode: String?)

    fun discover(executable: String?, pair: Boolean = false): Address {
        val init =
            if (executable != null) {
                "wm=${shellQuote(executable)}; [ -x \"\$wm\" ] || exit 44"
            } else {
                """
            wm="${'$'}HOME/.wingmate/downloads/$ASSET"
            if [ ! -x "${'$'}wm" ]; then
                wm="${'$'}HOME/.wingmate/bin/wingmate"
                [ -x "${'$'}wm" ] || wm=${'$'}(command -v wingmate) || exit 44
            fi
            """
                    .trimIndent()
            }
        val options = if (pair) " --pair" else ""
        val result =
            exec(
                """
            $init
            if ! "${'$'}wm" connect-info >/dev/null 2>&1; then "${'$'}wm" service-start >/dev/null || exit; fi
            printf '\n$MARKER\n'
            exec "${'$'}wm" connect-info$options
            """
                    .trimIndent(),
                150,
            )
        if (result.exitCode == 44) throw MissingWingmate()
        if (result.exitCode != 0)
            throw IOException("Wingmate gateway preparation failed (${result.exitCode})")
        return parseAddress(result.stdout, pair)
    }
}

internal fun parseAddress(stdout: String, pair: Boolean): WingmateGateway.Address {
    val json = JSONObject(stdout.substringAfterLast("$MARKER\n", ""))
    val port = json.getInt("port")
    val url = URI(json.getString(if (pair) "pairing_url" else "url"))
    val code = url.rawQuery?.removePrefix("auth=")
    if (
        json.getInt("schema_version") != 1 ||
            json.getString("host") != "127.0.0.1" ||
            port !in 1..65535 ||
            url.scheme != "http" ||
            url.host != "127.0.0.1" ||
            url.port != port ||
            url.rawUserInfo != null ||
            url.rawFragment != null ||
            url.rawPath !in listOf("", "/") ||
            (if (pair) url.rawQuery != "auth=$code" || code?.matches(UUID_PATTERN) != true
            else url.rawQuery != null)
    )
        throw IOException("Invalid Wingmate gateway address")
    return WingmateGateway.Address(port, code)
}

internal val UUID_PATTERN = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
