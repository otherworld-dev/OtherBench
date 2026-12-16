package dev.otherworld.otherbench.notify

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** One server-sent event: its name (`message` when the server gave none) and its data. */
data class SseEvent(val event: String, val data: String)

/**
 * Reads a `text/event-stream` one line at a time (lines without their end),
 * as the server's `sseStream` writes it: `event:` and `data:` lines, a blank
 * line ending each record, `:` lines as keepalive comments.
 */
class SseParser {
    private var event: String? = null
    private val data = StringBuilder()
    private var hasData = false

    /** Feeds one line; returns the event a blank line completes, if any. */
    fun feed(line: String): SseEvent? {
        if (line.isEmpty()) {
            val done = if (hasData) SseEvent(event ?: "message", data.toString()) else null
            event = null
            data.setLength(0)
            hasData = false
            return done
        }
        if (line.startsWith(":")) return null
        val colon = line.indexOf(':')
        val field = if (colon == -1) line else line.substring(0, colon)
        var value = if (colon == -1) "" else line.substring(colon + 1)
        if (value.startsWith(" ")) value = value.substring(1)
        when (field) {
            "event" -> event = value
            "data" -> {
                if (hasData) data.append('\n')
                data.append(value)
                hasData = true
            }
        }
        return null
    }
}

/** What `/api/push/stream` sends for each notification (the server's `PushPayload`). */
@Serializable
data class PushPayload(
    val title: String,
    val body: String,
    val chatId: String? = null,
    val kind: String,
    val tag: String,
)

private val json = Json { ignoreUnknownKeys = true }

/** The payload of a `push` event, or null if it isn't one this app understands. */
fun parsePush(data: String): PushPayload? = try {
    json.decodeFromString(PushPayload.serializer(), data)
} catch (_: Exception) {
    null
}

/** Waits between tries to reach the server: 2 s, doubling, at most 5 minutes; back to 2 s once connected. */
class Backoff(private val firstMs: Long = 2_000, private val maxMs: Long = 300_000) {
    private var next = firstMs
    fun nextDelay(): Long = next.also { next = (next * 2).coerceAtMost(maxMs) }
    fun reset() {
        next = firstMs
    }
}
