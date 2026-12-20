package dev.otherworld.otherbench

import java.net.URLDecoder
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.X509TrustManager

/**
 * Trusting one computer by its key. The desktop app's remote access (docs/features/remote-access-desktop.md) serves
 * a certificate it made itself; no CA signs it, so there is nothing to install on the phone. Instead the QR code in
 * the desktop app's Settings carries the key's pin (SHA-256 of its SubjectPublicKeyInfo, base64url), and with a pin
 * saved the app accepts exactly that key and nothing else: not another certificate, and not one a CA on the phone
 * would vouch for. The certificate's names and dates aren't checked then, on purpose: the computer's address may
 * change and its certificate is made again, and the key is what stays.
 */
object Pinning {
    private val PIN = Regex("^[A-Za-z0-9_-]{43}$")

    fun isPin(text: String): Boolean = PIN.matches(text)

    /** The pin of a certificate's public key. */
    fun pinOf(cert: X509Certificate): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded))

    /** What a QR code from the desktop app holds: where OtherBench is, and its key's pin. */
    data class Pairing(val origin: String, val pin: String)

    /** Reads `otherbench://connect?url=<https address>&pin=<pin>`; null for anything else. */
    fun parsePairing(text: String): Pairing? {
        val trimmed = text.trim()
        val prefix = "otherbench://connect?"
        if (!trimmed.startsWith(prefix, ignoreCase = true)) return null
        val params = HashMap<String, String>()
        for (part in trimmed.substring(prefix.length).split('&')) {
            val eq = part.indexOf('=')
            if (eq <= 0) continue
            val value = try {
                URLDecoder.decode(part.substring(eq + 1), "UTF-8")
            } catch (_: Exception) {
                return null
            }
            params[part.substring(0, eq)] = value
        }
        val origin = (ServerAddress.parse(params["url"] ?: return null) as? ServerAddress.Result.Ok)?.origin ?: return null
        val pin = params["pin"] ?: return null
        return if (isPin(pin)) Pairing(origin, pin) else null
    }

    /**
     * A trust manager that takes a server only when the key of the certificate it presents has this pin. It checks
     * something stricter than a CA would, not nothing: a server with any other key is refused, whoever signed it.
     */
    class PinnedTrustManager(private val pin: String) : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String): Unit = throw CertificateException("OtherBench doesn't take client certificates.")

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            val leaf = chain.firstOrNull() ?: throw CertificateException("The server sent no certificate.")
            if (pinOf(leaf) != pin) throw CertificateException(WRONG_KEY)
        }

        /** The form Android's own TLS code looks for (by name) on a trust manager that isn't the platform's. */
        @Suppress("unused")
        fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, host: String): List<X509Certificate> {
            checkServerTrusted(chain, authType)
            return chain.toList()
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    const val WRONG_KEY = "This isn't the computer whose QR code was scanned: its key is different."
}
