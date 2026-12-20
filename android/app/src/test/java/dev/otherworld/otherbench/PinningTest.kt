package dev.otherworld.otherbench

import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.cert.CertificateException
import javax.net.ssl.SSLException

class PinningTest {
    private val pin = "A".repeat(43)

    @Test fun readsThePairingLinkFromTheQrCode() {
        assertEquals(
            Pinning.Pairing("https://192.168.1.20:4747", pin),
            Pinning.parsePairing("otherbench://connect?url=https%3A%2F%2F192.168.1.20%3A4747&pin=$pin"),
        )
        // Anything else is not a pairing: another scheme, plain http, a path, a pin of the wrong shape, a web link.
        assertNull(Pinning.parsePairing("https://192.168.1.20:4747"))
        assertNull(Pinning.parsePairing("otherbench://connect?url=http%3A%2F%2F192.168.1.20%3A4747&pin=$pin"))
        assertNull(Pinning.parsePairing("otherbench://connect?url=https%3A%2F%2F192.168.1.20%3A4747%2Fx&pin=$pin"))
        assertNull(Pinning.parsePairing("otherbench://connect?url=https%3A%2F%2F192.168.1.20%3A4747&pin=short"))
        assertNull(Pinning.parsePairing("otherbench://connect?url=https%3A%2F%2F192.168.1.20%3A4747"))
        assertNull(Pinning.parsePairing("otherbench://connect?pin=$pin"))
        assertNull(Pinning.parsePairing(""))
    }

    @Test fun thePinIsOfTheKeyNotTheCertificate() {
        val first = HeldCertificate.Builder().addSubjectAlternativeName("192.168.1.20").build()
        // The same key under a new certificate (a new address): the same pin.
        val again = HeldCertificate.Builder().keyPair(first.keyPair).addSubjectAlternativeName("192.168.1.57").build()
        val other = HeldCertificate.Builder().addSubjectAlternativeName("192.168.1.20").build()
        assertEquals(Pinning.pinOf(first.certificate), Pinning.pinOf(again.certificate))
        assertFalse(Pinning.pinOf(first.certificate) == Pinning.pinOf(other.certificate))
        assertTrue(Pinning.isPin(Pinning.pinOf(first.certificate)))
    }

    @Test fun theTrustManagerTakesOnlyThePinnedKey() {
        val mine = HeldCertificate.Builder().build()
        val other = HeldCertificate.Builder().build()
        val trust = Pinning.PinnedTrustManager(Pinning.pinOf(mine.certificate))
        trust.checkServerTrusted(arrayOf(mine.certificate), "ECDHE_ECDSA")
        assertThrows(CertificateException::class.java) { trust.checkServerTrusted(arrayOf(other.certificate), "ECDHE_ECDSA") }
        assertThrows(CertificateException::class.java) { trust.checkServerTrusted(emptyArray(), "ECDHE_ECDSA") }
        assertThrows(CertificateException::class.java) { trust.checkClientTrusted(arrayOf(mine.certificate), "ECDHE_ECDSA") }
    }

    /** A server with a certificate no CA signed, as the desktop app's remote access serves. */
    private fun serverWith(cert: HeldCertificate): MockWebServer = MockWebServer().apply {
        useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
        enqueue(MockResponse().setBody("{\"status\":\"ok\"}"))
        start()
    }

    @Test fun thePinnedClientReachesItsServerWhateverItsAddressAndNoOther() {
        // The certificate names another address than the one it is reached at: the key is what counts.
        val mine = HeldCertificate.Builder().addSubjectAlternativeName("192.168.1.20").build()
        val server = serverWith(mine)
        try {
            val client = Http.client(Pinning.pinOf(mine.certificate))
            client.newCall(Request.Builder().url(server.url("/api/health")).build()).execute().use { res ->
                assertEquals(200, res.code)
            }
            // The phone's ordinary trust refuses the same server: nothing signed its certificate.
            assertThrows(SSLException::class.java) { Http.client(null).newCall(Request.Builder().url(server.url("/api/health")).build()).execute().close() }
        } finally {
            server.shutdown()
        }

        val impostor = serverWith(HeldCertificate.Builder().addSubjectAlternativeName("192.168.1.20").build())
        try {
            assertThrows(SSLException::class.java) {
                Http.client(Pinning.pinOf(mine.certificate)).newCall(Request.Builder().url(impostor.url("/api/health")).build()).execute().close()
            }
        } finally {
            impostor.shutdown()
        }
    }
}
