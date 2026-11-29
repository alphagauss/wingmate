package dev.wingmate.mobile.ssh

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

private val timer = Executors.newSingleThreadScheduledExecutor { task ->
    Thread(task, "wingmate-ssh-timeouts").apply { isDaemon = true }
}

internal fun <T> withGatewayDeadline(stream: SshStream, seconds: Long, action: () -> T): T {
    return withSshDeadline(stream::close, seconds, action)
}

internal fun <T> withSshDeadline(close: () -> Unit, seconds: Long, action: () -> T): T {
    val deadline = timer.schedule(close, seconds, TimeUnit.SECONDS)
    try {
        return action()
    } finally {
        deadline.cancel(false)
    }
}

data class SshGatewayIdentity(val id: String?, val name: String)

class GatewayEndpoint
internal constructor(
    val port: Int,
    internal val dial: () -> SshStream,
) {
    constructor(session: SshSession, port: Int) : this(port, { session.openGateway(port) })

    internal val authority = "127.0.0.1:$port"
    internal val cookieName = "wingmate_share_$port"

    fun inspect(): SshGatewayIdentity {
        val (head, body) = request("GET", "/_wingmate")
        if (head.status != 200) throw IOException("Wingmate gateway is not available")
        val identity = JSONObject(body)
        val id = identity.optString("host_id").lowercase().ifEmpty { null }
        if (
            identity.optString("product") != "wingmate" ||
                identity.optString("transport") != "local" ||
                (id != null && !id.matches(UUID_PATTERN))
        ) {
            throw IOException("Invalid Wingmate gateway identity")
        }
        return SshGatewayIdentity(id, identity.optString("name"))
    }

    fun hasSession(hostId: String?, token: String): Boolean {
        require(token.matches(UUID_PATTERN))
        val (reply) = request("GET", "/_wingmate/session", listOf("Cookie" to "$cookieName=$token"))
        return when (reply.status) {
            204 -> reply["x-wingmate-host-id"] == hostId
            401 -> false
            else -> throw IOException("Wingmate session check failed (${reply.status})")
        }
    }

    private fun binding(hostId: String, proof: String): List<Pair<String, String>> {
        require(hostId.matches(UUID_PATTERN) && proof.matches(UUID_PATTERN))
        return listOf("X-Wingmate-Host-Id" to hostId, "X-Wingmate-Device" to "android:$proof")
    }

    fun bindSession(hostId: String, proof: String, token: String) {
        val (reply) =
            request(
                "POST",
                "/_wingmate/session",
                binding(hostId, proof) +
                    listOf(
                        "Cookie" to "$cookieName=$token",
                        "Origin" to "http://$authority",
                    ),
                "",
            )
        if (reply.status != 204 || reply["x-wingmate-host-id"] != hostId) throw SshPairRequired()
    }

    fun pair(hostId: String?, proof: (String) -> String, code: String): String {
        require(code.matches(UUID_PATTERN))
        val (head) =
            request(
                "POST",
                "/?auth",
                listOf(
                    "Origin" to "http://$authority",
                    "Content-Type" to "text/plain",
                ) + (hostId?.let { binding(it, proof(it)) } ?: emptyList()),
                code,
            )
        if (head.status != 204) throw IOException("Wingmate pairing failed (${head.status})")
        return head.values("set-cookie").firstNotNullOfOrNull { gatewayCookie(it, cookieName) }
            ?: throw IOException("Wingmate pairing returned no session")
    }

    private fun request(
        method: String,
        path: String,
        headers: List<Pair<String, String>> = emptyList(),
        body: String? = null,
    ): Pair<HttpHead, String> =
        dial().use { stream ->
            withGatewayDeadline(stream, 10) {
                HttpHead(
                        "$method $path HTTP/1.1",
                        listOf("Host" to authority, "Connection" to "close") +
                            headers +
                            listOfNotNull(body?.let { "Content-Length" to it.length.toString() }),
                    )
                    .write(stream.output)
                if (body != null) stream.output.write(body.toByteArray())
                stream.output.flush()
                val input = stream.input.buffered()
                val head = readResponse(input)
                val output = ByteArrayOutputStream()
                if (head.status !in listOf(204, 304)) {
                    val limited =
                        object : OutputStream() {
                            override fun write(value: Int) {
                                if (output.size() == 4096)
                                    throw IOException("Invalid gateway reply size")
                                output.write(value)
                            }

                            override fun write(buffer: ByteArray, offset: Int, length: Int) {
                                if (length > 4096 - output.size())
                                    throw IOException("Invalid gateway reply size")
                                output.write(buffer, offset, length)
                            }
                        }
                    copyHttpBody(input, limited, head.bodyLength(), preserveChunking = false)
                }
                head to output.toString("UTF-8")
            }
        }
}

internal fun gatewayCookie(value: String, name: String): String? =
    value
        .substringBefore(';')
        .takeIf { it.startsWith("$name=") }
        ?.substringAfter('=')
        ?.takeIf { it.matches(UUID_PATTERN) }

internal data class HttpHead(val line: String, val fields: List<Pair<String, String>>) {
    operator fun get(name: String): String? = values(name).singleOrNull()

    fun values(name: String): List<String> =
        fields.filter { it.first.equals(name, true) }.map { it.second }

    val status: Int
        get() =
            line.split(' ', limit = 3).getOrNull(1)?.toIntOrNull()?.takeIf { it in 100..599 }
                ?: throw IOException("Invalid HTTP response")

    fun write(output: OutputStream) {
        output.wire("$line\r\n")
        for ((name, value) in fields) output.wire("$name: $value\r\n")
        output.wire("\r\n")
    }

    // null is no framing, -1 is a chunked body.
    fun bodyLength(): Long? {
        val lengths = values("content-length")
        val transfers = values("transfer-encoding")
        if (transfers.isNotEmpty()) {
            if (!transfers.singleOrNull().equals("chunked", true) || lengths.isNotEmpty())
                throw IOException("Invalid HTTP transfer framing")
            return -1
        }
        if (lengths.isEmpty()) return null
        return lengths.singleOrNull()?.takeIf { it.matches(Regex("[0-9]+")) }?.toLongOrNull()
            ?: throw IOException("Invalid HTTP body length")
    }
}

private val fieldName = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")

internal fun readHead(input: InputStream): HttpHead {
    val line = input.wireLine()
    val fields = mutableListOf<Pair<String, String>>()
    repeat(100) {
        val field = input.wireLine()
        if (field.isEmpty()) return HttpHead(line, fields)
        val name = field.substringBefore(':')
        if (':' !in field || !name.matches(fieldName)) throw IOException("Invalid HTTP header")
        fields.add(name to field.substringAfter(':').trim())
    }
    throw IOException("Too many HTTP headers")
}

internal fun readResponse(input: InputStream): HttpHead {
    repeat(8) {
        val reply = readHead(input)
        if (!reply.line.startsWith("HTTP/1.1 ") && !reply.line.startsWith("HTTP/1.0 ")) {
            throw IOException("Invalid HTTP response")
        }
        if (reply.status !in 100..199 || reply.status == 101) return reply
    }
    throw IOException("Invalid HTTP informational responses")
}

private fun InputStream.wireLine(): String {
    val line = ByteArrayOutputStream()
    while (line.size() < 8192) {
        val character = read()
        if (character == -1) throw EOFException()
        if (character == 13 && read() == 10) return line.toString("ISO-8859-1")
        if (character < 32 && character != 9 || character == 127)
            throw IOException("Invalid HTTP line")
        line.write(character)
    }
    throw IOException("HTTP line is too long")
}

internal fun OutputStream.wire(value: String) = write(value.toByteArray(Charsets.ISO_8859_1))

internal fun copyHttpBody(
    input: InputStream,
    output: OutputStream,
    length: Long?,
    preserveChunking: Boolean = true,
) {
    val buffer = ByteArray(32768)
    fun copy(count: Long) {
        var remaining = count
        while (remaining > 0) {
            val read = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
            if (read < 0) throw EOFException()
            output.write(buffer, 0, read)
            output.flush()
            remaining -= read
        }
    }
    when (length) {
        null -> input.copyTo(output)
        -1L ->
            while (true) {
                val line = input.wireLine()
                val size =
                    line
                        .substringBefore(';')
                        .takeIf { it.matches(Regex("[0-9a-fA-F]+")) }
                        ?.toLongOrNull(16) ?: throw IOException("Invalid HTTP chunk size")
                if (preserveChunking) output.wire("${size.toString(16)}\r\n")
                if (size == 0L) {
                    readHeadWithTrailers(input)
                    if (preserveChunking) output.wire("\r\n")
                    break
                }
                copy(size)
                if (input.wireLine().isNotEmpty()) throw IOException("Invalid HTTP chunk framing")
                if (preserveChunking) output.wire("\r\n")
                output.flush()
            }
        else -> copy(length)
    }
    output.flush()
}

private fun readHeadWithTrailers(input: InputStream) {
    repeat(100) { if (input.wireLine().isEmpty()) return }
    throw IOException("Too many HTTP trailers")
}
