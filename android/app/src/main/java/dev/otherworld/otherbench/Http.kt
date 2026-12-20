package dev.otherworld.otherbench

import android.webkit.CookieManager
import okhttp3.OkHttpClient
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext

/**
 * Native requests to the server (the address check, the notification stream, downloads). Without a pin,
 * certificates are checked as the network security config says: the system's CAs and any the user installed (for
 * `--tls auto`'s own CA). With a pin (a QR code was scanned, see `Pinning`), only the computer with that key is
 * accepted.
 */
object Http {
    /** Added to the WebView's own User-Agent so the server's device list says "OtherBench app on Android". */
    val userAgentSuffix: String = "OtherBenchAndroid/${BuildConfig.VERSION_NAME}"

    /** The name of the server's sign-in cookie (`SESSION_COOKIE` with hono's `host` prefix). */
    const val SESSION_COOKIE = "__Host-otherbench_session"

    /**
     * The sign-in cookie the WebView holds for [origin], as `name=value`, or
     * null when the app isn't signed in there. The notification stream sends
     * it, so signing in once in the app covers both.
     */
    fun sessionCookie(origin: String): String? {
        val all = CookieManager.getInstance().getCookie(origin) ?: return null
        return findSessionCookie(all)
    }

    /** The sign-in cookie in a `Cookie` header's worth of cookies. */
    fun findSessionCookie(cookies: String): String? =
        cookies.split(';').map { it.trim() }.firstOrNull { it.startsWith("$SESSION_COOKIE=") && it.length > SESSION_COOKIE.length + 1 }

    /** One client, with its connection pool and threads shared by the ones made from it. */
    private val base: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .build()
    }

    private var pinnedFor: String? = null
    private var pinned: OkHttpClient? = null

    /** The client for a server: the phone's own trust when [pin] is null, else only the key with that pin. */
    @Synchronized
    fun client(pin: String?): OkHttpClient {
        if (pin == null) return base
        pinned?.takeIf { pinnedFor == pin }?.let { return it }
        val trust = Pinning.PinnedTrustManager(pin)
        val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val made = base.newBuilder()
            .sslSocketFactory(ssl.socketFactory, trust)
            // The name isn't what identifies this computer (its address may change): its key is, checked again here.
            .hostnameVerifier { _, session -> runCatching { Pinning.pinOf(session.peerCertificates[0] as X509Certificate) == pin }.getOrDefault(false) }
            .build()
        pinnedFor = pin
        pinned = made
        return made
    }

    /** The same client for the notification stream, which may sit quiet for a while between keepalives. */
    fun streamClient(pin: String?): OkHttpClient = client(pin).newBuilder().readTimeout(90, TimeUnit.SECONDS).build()
}
