package dev.otherworld.otherbench

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerAddressTest {
    private fun ok(input: String): String = (ServerAddress.parse(input) as ServerAddress.Result.Ok).origin
    private fun bad(input: String): String = (ServerAddress.parse(input) as ServerAddress.Result.Bad).reason

    @Test fun addsHttpsAndKeepsThePort() {
        assertEquals("https://pc.example:4747", ok("pc.example:4747"))
        assertEquals("https://pc.example:4747", ok("  https://PC.example:4747/  "))
        assertEquals("https://pc.example", ok("https://pc.example:443"))
        assertEquals("https://10.8.0.2:4747", ok("10.8.0.2:4747"))
        assertEquals("https://my_pc.lan:4747", ok("my_pc.lan:4747"))
    }

    @Test fun refusesWhatOtherBenchCantUse() {
        assertTrue(bad("").contains("Type the address"))
        assertTrue(bad("http://pc.example:4747").contains("https"))
        assertTrue(bad("ftp://pc.example").contains("https"))
        assertTrue(bad("https://pc.example/chats").contains("without a path"))
        assertTrue(bad("https://pc.example/?x=1").contains("without anything after"))
        assertTrue(bad("https://adam:pw@pc.example").contains("user name"))
        assertTrue(bad("https://").contains("no server name"))
        assertTrue(bad("pc .example").contains("no spaces"))
    }

    @Test fun sameOriginComparesSchemeHostAndPort() {
        assertTrue(ServerAddress.sameOrigin("https://pc.example:4747/?chat=1", "https://pc.example:4747"))
        assertTrue(ServerAddress.sameOrigin("https://PC.example/x", "https://pc.example:443"))
        assertTrue(ServerAddress.sameOrigin("https://my_pc.lan:4747/api/x?a=b|c{d}", "https://my_pc.lan:4747"))
        assertFalse(ServerAddress.sameOrigin("blob:https://pc.example/123", "https://pc.example"))
        assertFalse(ServerAddress.sameOrigin("https://pc.example:4748/", "https://pc.example:4747"))
        assertFalse(ServerAddress.sameOrigin("http://pc.example:4747/", "https://pc.example:4747"))
        assertFalse(ServerAddress.sameOrigin("https://evil.example/", "https://pc.example"))
        assertFalse(ServerAddress.sameOrigin("not a url", "https://pc.example"))
    }
}
