package dev.otherworld.otherbench

import android.webkit.CookieManager
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * Native requests to the server (the address check and the notification
 * stream). Certificates are checked as the network security config says:
 * the system's CAs and any the user installed (for `--tls auto`'s own CA).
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

    /** One client for the address check, with its connection pool and threads shared. */
    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .build()
    }

    /** The same client for the notification stream, which may sit quiet for a while between keepalives. */
    val streamClient: OkHttpClient by lazy { client.newBuilder().readTimeout(90, TimeUnit.SECONDS).build() }
}
