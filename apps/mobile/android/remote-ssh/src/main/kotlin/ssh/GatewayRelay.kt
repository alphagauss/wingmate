package dev.wingmate.mobile.ssh

import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicBoolean

class GatewayRelay(
    private val hostId: String?,
    token: String,
    private val open: () -> Pair<GatewayEndpoint, SshStream>,
) : Closeable {
    private val listener = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
    private val authority = "127.0.0.1:${listener.localPort}"
    val origin = "http://$authority"
    private val cookieName = "wingmate_relay_${UUID.randomUUID().toString().replace("-", "")}"
    private val nonce = UUID.randomUUID().toString()
    val cookie = "$cookieName=$nonce; Path=/; HttpOnly; SameSite=Strict"
    @Volatile private var session: String? = token
    private val closed = AtomicBoolean()
    private val sockets = ConcurrentHashMap<Socket, SshStreamHolder>()
    private val permits = Semaphore(32)
    private val workers = Executors.newCachedThreadPool {
        Thread(it, "wingmate-ssh-relay").apply { isDaemon = true }
    }

    init {
        workers.execute {
            while (!closed.get()) {
                val socket =
                    try {
                        listener.accept()
                    } catch (_: IOException) {
                        break
                    }
                if (!permits.tryAcquire()) {
                    socket.close()
                    continue
                }
                val holder = SshStreamHolder()
                sockets[socket] = holder
                try {
                    workers.execute {
                        try {
                            socket.use { relay(it, holder) }
                        } catch (_: IOException) {
                            // The browser disconnected or the upstream closed the connection.
                        } finally {
                            sockets.remove(socket)
                            holder.close()
                            permits.release()
                        }
                    }
                } catch (_: java.util.concurrent.RejectedExecutionException) {
                    sockets.remove(socket)
                    socket.close()
                    permits.release()
                }
            }
        }
    }

    private fun relay(socket: Socket, holder: SshStreamHolder) {
        socket.soTimeout = 10_000
        val input = socket.getInputStream().buffered()
        val output = socket.getOutputStream()
        val incoming = readHead(input)
        val request = incoming.line.split(' ')
        val path = request.getOrNull(1).orEmpty()
        if (
            request.size != 3 ||
                request[2] != "HTTP/1.1" ||
                !request[0].matches(method) ||
                request[0] in listOf("CONNECT", "TRACE") ||
                !path.startsWith('/') ||
                path.startsWith("//") ||
                path.any { it <= ' ' || it.code >= 127 || it == '\\' || it == '#' } ||
                incoming["host"] != authority ||
                incoming.values("origin").any { it != origin } ||
                incoming.values("sec-fetch-site").any { it !in listOf("same-origin", "none") } ||
                incoming.values("cookie").none { value ->
                    value.split(';').any { it.trim() == "$cookieName=$nonce" }
                } ||
                (request[0] == "POST" && path == "/?auth")
        ) {
            reply(output, "403 Forbidden")
            return
        }
        val body = incoming.bodyLength()
        val websocket = incoming["upgrade"].equals("websocket", true)
        val (upstream, stream) =
            try {
                open()
            } catch (_: Exception) {
                reply(output, "502 Bad Gateway")
                return
            }
        holder.attach(stream)
        if (closed.get()) return
        val headers =
            connectionHeaders(incoming, websocket, body)
                .filterNot { (name) ->
                    name.lowercase() in
                        setOf(
                            "host",
                            "origin",
                            "cookie",
                            "authorization",
                            "referer",
                            "expect",
                            "x-wingmate-device",
                            "x-wingmate-host-id",
                        )
                }
                .toMutableList()
        headers.add("Host" to upstream.authority)
        hostId?.let { headers.add("X-Wingmate-Host-Id" to it) }
        if (incoming["origin"] != null) headers.add("Origin" to "http://${upstream.authority}")
        session?.let { headers.add("Cookie" to "${upstream.cookieName}=$it") }
        HttpHead(incoming.line, headers).write(stream.output)
        stream.output.flush()
        if (body != null) {
            if (incoming["expect"].equals("100-continue", true))
                output.wire("HTTP/1.1 100 Continue\r\n\r\n")
            socket.soTimeout = 45_000
            // Drain uploads concurrently in case the upstream responds before reading the body.
            workers.execute {
                try {
                    copyHttpBody(input, stream.output, body)
                } catch (_: IOException) {
                    holder.close()
                }
            }
        }
        val source = stream.input.buffered()
        val waitSeconds =
            if (request[0] == "GET" && path.startsWith("/_wingmate/routes?since=")) 70L else 45L
        val response = withGatewayDeadline(stream, waitSeconds) { readResponse(source) }
        val switched = response.status == 101
        if (
            switched &&
                (!websocket || !response["upgrade"].equals("websocket", true) || body != null)
        )
            throw IOException("Invalid WebSocket upgrade")
        val responseBody = response.bodyLength()
        response
            .values("set-cookie")
            .firstOrNull { it.startsWith("${upstream.cookieName}=") }
            ?.let {
                session = gatewayCookie(it, upstream.cookieName)
            }
        val responseHeaders =
            connectionHeaders(response, switched, responseBody)
                .filterNot { (name) ->
                    name.equals("set-cookie", true) || name.equals("clear-site-data", true)
                }
                .map { (name, value) ->
                    name to
                        when (name.lowercase()) {
                            "location" -> rewriteLocation(value, upstream.authority, origin)
                            "access-control-allow-origin" ->
                                if (value == "http://${upstream.authority}") origin else value
                            else -> value
                        }
                }
        HttpHead(response.line, responseHeaders).write(output)
        output.flush()
        if (switched) {
            socket.soTimeout = 0
            workers.execute {
                try {
                    copyAndFlush(input, stream.output)
                } catch (_: IOException) {
                    Unit
                } finally {
                    holder.close()
                }
            }
            copyAndFlush(source, output)
        } else if (request[0] != "HEAD" && response.status !in listOf(204, 304)) {
            copyHttpBody(source, output, responseBody)
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        listener.close()
        for ((socket, holder) in sockets.entries) {
            runCatching { socket.close() }
            holder.close()
        }
        workers.shutdownNow()
    }
}

private val method = Regex("[A-Z]{1,16}")
private val hopHeaders =
    setOf(
        "connection",
        "proxy-connection",
        "proxy-authorization",
        "proxy-authenticate",
        "keep-alive",
        "te",
        "trailer",
        "upgrade",
        "transfer-encoding",
        "content-length",
    )

private fun connectionHeaders(
    head: HttpHead,
    websocket: Boolean,
    size: Long?,
): List<Pair<String, String>> {
    val extra = head.values("connection").flatMap { it.split(',') }.map { it.trim().lowercase() }
    return head.fields.filterNot { (name) ->
        name.lowercase() in hopHeaders || name.lowercase() in extra
    } +
        if (websocket) listOf("Connection" to "Upgrade", "Upgrade" to "websocket")
        else
            listOfNotNull(
                "Connection" to "close",
                when (size) {
                    null -> null
                    -1L -> "Transfer-Encoding" to "chunked"
                    else -> "Content-Length" to size.toString()
                },
            )
}

private fun rewriteLocation(value: String, upstream: String, local: String): String {
    val uri = runCatching { URI(value) }.getOrNull() ?: return value
    return if (uri.scheme == "http" && uri.rawAuthority == upstream)
        local + value.substringAfter(upstream)
    else value
}

private fun reply(output: OutputStream, status: String) {
    output.wire("HTTP/1.1 $status\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
}

private fun copyAndFlush(input: InputStream, output: OutputStream) {
    val buffer = ByteArray(8192)
    while (true) {
        val count = input.read(buffer)
        if (count < 0) return
        output.write(buffer, 0, count)
        output.flush()
    }
}

private class SshStreamHolder : Closeable {
    private var stream: SshStream? = null
    private var closed = false

    @Synchronized
    fun attach(stream: SshStream) {
        if (closed) stream.close() else this.stream = stream
    }

    @Synchronized
    override fun close() {
        closed = true
        runCatching { stream?.close() }
        stream = null
    }
}
