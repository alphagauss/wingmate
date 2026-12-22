package dev.wingmate.mobile.theme

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet

internal data class ErrorRecord(
    val id: String,
    val identity: String?,
    val title: String,
    val source: String,
    val details: String,
    val timestampMs: Long,
    val count: Int,
)

internal object ErrorCenter {
    private const val MAX_MESSAGE_CHARS = 500
    private const val MAX_DETAILS_CHARS = 16_000
    private const val MAX_HISTORY = 50
    private const val MAX_NOTICES = 500
    private const val DEDUPE_WINDOW_MS = 10_000L

    private val urlCredsRegex = Regex("""(?i)(https?://)[^\s/@]+:[^\s/@]+@""")
    private val authSchemeRegex = Regex("""(?i)\b(Bearer|Basic)\s+[^\s"',;)}]+""")
    private val kvSecretRegex =
        Regex(
            """(?i)((?:[\w-]*(?:token|password|secret)|api[_-]?key|apikey|authorization)["']?\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[redacted\])(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^\s"'&,;)}]+)""",
        )
    private val tokenPrefixRegex =
        Regex("""\b(?:sk-(?:ant-|proj-)?|xai-|gsk_)[A-Za-z0-9_-]{8,}\b""")
    private val googleKeyRegex = Regex("""\bAIza[A-Za-z0-9_-]{20,}\b""")

    private val lock = Any()
    private val reports = ArrayList<ErrorRecord>()
    private val notices = LinkedHashMap<String, String>()
    private val listeners = CopyOnWriteArraySet<() -> Unit>()

    fun redactErrorText(value: String?): String {
        if (value.isNullOrEmpty()) return ""
        var text = urlCredsRegex.replace(value, "$1[redacted]@")
        text = authSchemeRegex.replace(text, "$1 [redacted]")
        text = kvSecretRegex.replace(text, "$1[redacted]")
        text = tokenPrefixRegex.replace(text, "[redacted]")
        text = googleKeyRegex.replace(text, "[redacted]")
        return text.take(MAX_DETAILS_CHARS).trim()
    }

    fun firstLine(value: String?, fallback: String): String {
        val safe = redactErrorText(value)
        val line = safe.lineSequence().firstOrNull()?.take(MAX_MESSAGE_CHARS)?.trim().orEmpty()
        return line.ifEmpty { fallback }
    }

    /**
     * 解析网关返回的错误正文，兼容结构化 `{ "error": { code, message, details } }`、 简单 `{ "error": "..." }`
     * 及旧版纯文本；拒绝把 HTML 页面原文带入界面。
     */
    fun parseGatewayErrorMessage(body: String?, fallback: String): String {
        val trimmed = body?.trim().orEmpty()
        if (trimmed.isEmpty()) return fallback
        if (
            trimmed.startsWith("<!doctype", ignoreCase = true) ||
                trimmed.startsWith("<html", ignoreCase = true)
        ) {
            return fallback
        }
        if (trimmed.startsWith("{")) {
            val extracted =
                extractJsonStringField(trimmed, "message")
                    ?: extractJsonStringField(trimmed, "error")
            return if (!extracted.isNullOrBlank()) firstLine(extracted, fallback) else fallback
        }
        return firstLine(trimmed, fallback)
    }

    private fun extractJsonStringField(json: String, field: String): String? {
        val pattern = Regex(""""$field"\s*:\s*"((?:\\.|[^"\\])*)"""")
        val raw = pattern.find(json)?.groupValues?.getOrNull(1) ?: return null
        return unescapeJsonString(raw)
    }

    private fun unescapeJsonString(raw: String): String {
        val out = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '\\' && i + 1 < raw.length) {
                when (val next = raw[i + 1]) {
                    '"',
                    '\\',
                    '/' -> out.append(next)
                    'n' -> out.append('\n')
                    'r' -> out.append('\r')
                    't' -> out.append('\t')
                    'u' ->
                        if (i + 5 < raw.length) {
                            val code = raw.substring(i + 2, i + 6).toIntOrNull(16)
                            if (code != null) {
                                out.append(code.toChar())
                                i += 4
                            }
                        }
                    else -> out.append(next)
                }
                i += 2
            } else {
                out.append(ch)
                i += 1
            }
        }
        return out.toString()
    }

    fun report(
        title: String,
        source: String = "",
        details: String = "",
        identity: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): ErrorRecord {
        val safeTitle = firstLine(title, "操作失败")
        val safeSource = firstLine(source, "")
        val safeDetails = redactErrorText(details)
        val normalizedId = identity?.takeIf { it.isNotBlank() }
        val record: ErrorRecord
        synchronized(lock) {
            val existingIndex = reports.indexOfFirst { item ->
                if (normalizedId != null) {
                    item.identity == normalizedId
                } else {
                    item.identity == null &&
                        item.title == safeTitle &&
                        item.source == safeSource &&
                        item.details == safeDetails &&
                        nowMs - item.timestampMs < DEDUPE_WINDOW_MS
                }
            }
            record =
                if (existingIndex >= 0) {
                    val prev = reports.removeAt(existingIndex)
                    prev.copy(
                        title = safeTitle,
                        source = safeSource,
                        details = safeDetails,
                        timestampMs = nowMs,
                        count = prev.count + 1,
                    )
                } else {
                    ErrorRecord(
                        id = UUID.randomUUID().toString(),
                        identity = normalizedId,
                        title = safeTitle,
                        source = safeSource,
                        details = safeDetails,
                        timestampMs = nowMs,
                        count = 1,
                    )
                }
            reports.add(0, record)
            while (reports.size > MAX_HISTORY) {
                reports.removeAt(reports.lastIndex)
            }
        }
        notifyListeners()
        return record
    }

    fun reportNotice(
        identity: String,
        title: String,
        source: String = "",
        details: String = "",
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        if (identity.isBlank()) return false
        synchronized(lock) {
            if (notices.containsKey(identity)) return false
            rememberNoticeLocked(identity, "reported")
        }
        report(title, source, details, identity, nowMs)
        return true
    }

    fun ignore(id: String) {
        val changed: Boolean
        synchronized(lock) {
            val index = reports.indexOfFirst { it.id == id }
            if (index >= 0) {
                val removed = reports.removeAt(index)
                removed.identity?.let {
                    if (!notices.containsKey(it)) rememberNoticeLocked(it, "reported")
                }
                changed = true
            } else {
                changed = false
            }
        }
        if (changed) notifyListeners()
    }

    fun clear() {
        val changed: Boolean
        synchronized(lock) {
            changed = reports.isNotEmpty()
            reports.clear()
        }
        if (changed) notifyListeners()
    }

    internal fun resetForTest() {
        synchronized(lock) {
            reports.clear()
            notices.clear()
        }
        notifyListeners()
    }

    fun records(): List<ErrorRecord> = synchronized(lock) { reports.toList() }

    fun count(): Int = synchronized(lock) { reports.size }

    fun observe(listener: () -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    fun copyable(record: ErrorRecord): String {
        val formatter =
            SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
        return listOf(
                formatter.format(Date(record.timestampMs)),
                record.source,
                record.title,
                record.details,
            )
            .filter { it.isNotBlank() }
            .joinToString("\n\n")
    }

    private fun rememberNoticeLocked(identity: String, state: String) {
        notices.remove(identity)
        notices[identity] = state
        while (notices.size > MAX_NOTICES) {
            val firstKey = notices.keys.firstOrNull() ?: break
            notices.remove(firstKey)
        }
    }

    private fun notifyListeners() {
        for (listener in listeners) listener()
    }
}
