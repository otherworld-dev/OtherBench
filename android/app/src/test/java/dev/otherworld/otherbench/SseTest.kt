package dev.otherworld.otherbench

import dev.otherworld.otherbench.notify.Backoff
import dev.otherworld.otherbench.notify.PushPayload
import dev.otherworld.otherbench.notify.SseEvent
import dev.otherworld.otherbench.notify.SseParser
import dev.otherworld.otherbench.notify.parsePush
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SseTest {
    private fun events(text: String): List<SseEvent> {
        val p = SseParser()
        return text.split("\n").mapNotNull { p.feed(it) }
    }

    @Test fun readsTheServersRecordsAndSkipsKeepalives() {
        val got = events(
            "event: hello\ndata: {\"prefs\":{}}\n\n: keepalive\n\nevent: push\ndata: {\"a\":1}\n\ndata: plain\n\n",
        )
        assertEquals(
            listOf(SseEvent("hello", "{\"prefs\":{}}"), SseEvent("push", "{\"a\":1}"), SseEvent("message", "plain")),
            got,
        )
    }

    @Test fun joinsMultiLineData() {
        assertEquals(listOf(SseEvent("x", "a\nb")), events("event: x\ndata: a\ndata: b\n\n"))
    }

    @Test fun readsAPushPayload() {
        assertEquals(
            PushPayload(title = "Fix the build", body = "Approval needed", chatId = "c1", kind = "approval", tag = "chat:c1"),
            parsePush("{\"title\":\"Fix the build\",\"body\":\"Approval needed\",\"chatId\":\"c1\",\"kind\":\"approval\",\"tag\":\"chat:c1\",\"extra\":1}"),
        )
        assertEquals(null, parsePush("{\"title\":\"t\",\"body\":\"b\",\"chatId\":null,\"kind\":\"test\",\"tag\":\"test\"}")?.chatId)
        assertNull(parsePush("not json"))
        assertNull(parsePush("{\"title\":\"only\"}"))
    }

    @Test fun backoffDoublesToFiveMinutesAndResets() {
        val b = Backoff()
        assertEquals(listOf(2_000L, 4_000L, 8_000L), List(3) { b.nextDelay() })
        repeat(10) { b.nextDelay() }
        assertEquals(300_000L, b.nextDelay())
        b.reset()
        assertEquals(2_000L, b.nextDelay())
    }

    @Test fun findsTheSessionCookie() {
        assertEquals("__Host-otherbench_session=abc", Http.findSessionCookie("a=1; __Host-otherbench_session=abc; b=2"))
        assertNull(Http.findSessionCookie("__Host-otherbench_session=; b=2"))
        assertNull(Http.findSessionCookie("otherbench_session=abc"))
    }
}
