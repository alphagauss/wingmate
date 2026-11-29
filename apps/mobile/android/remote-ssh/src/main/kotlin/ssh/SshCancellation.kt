package dev.wingmate.mobile.ssh

import java.net.Socket
import java.util.concurrent.CancellationException

class SshCancellation {
    private var cancelled = false
    private var socket: Socket? = null

    @Synchronized
    internal fun attach(socket: Socket) {
        check()
        this.socket = socket
    }

    @Synchronized
    fun detach() {
        check()
        socket = null
    }

    @Synchronized
    fun check() {
        if (cancelled) throw CancellationException()
    }

    @Synchronized
    fun cancel() {
        cancelled = true
        runCatching { socket?.close() }
        socket = null
    }
}
