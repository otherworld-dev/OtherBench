package dev.otherworld.otherbench

import java.net.URL

/**
 * The OtherBench address typed on the settings screen, made into an origin
 * (`https://host[:port]`). OtherBench is always served at the root, so a path
 * is refused rather than quietly dropped, as are a user name or password in
 * the address. Only https: sign-in needs it, and the app allows nothing else.
 *
 * `java.net.URL` rather than `URI`: it takes what browsers take, such as a
 * host name with `_` (`my_pc.lan`) or a `|` in a query, where `URI` refuses
 * or loses the host.
 */
object ServerAddress {
    sealed interface Result {
        data class Ok(val origin: String) : Result
        data class Bad(val reason: String) : Result
    }

    fun parse(input: String): Result {
        val text = input.trim()
        if (text.isEmpty()) return Result.Bad("Type the address you use for OtherBench in the browser.")
        if (text.any { it.isWhitespace() }) return Result.Bad("An address has no spaces in it.")
        val withScheme = if ("://" in text) text else "https://$text"
        val scheme = withScheme.substringBefore("://").lowercase()
        if (scheme != "https") return Result.Bad("OtherBench has to be reached over https.")
        val url = try {
            URL(withScheme)
        } catch (_: Exception) {
            return Result.Bad("That isn't a web address.")
        }
        val host = url.host?.lowercase().orEmpty()
        if (host.isEmpty()) return Result.Bad("That address has no server name.")
        if (url.userInfo != null) return Result.Bad("Leave the user name and password out of the address.")
        val path = url.path.orEmpty()
        if (path.isNotEmpty() && path != "/") return Result.Bad("Use just the server's address, without a path.")
        if (url.query != null || url.ref != null) return Result.Bad("Use just the server's address, without anything after it.")
        if (url.port > 65535) return Result.Bad("That port number is too big.")
        val port = if (url.port == -1 || url.port == 443) "" else ":${url.port}"
        val shownHost = if (':' in host && !host.startsWith("[")) "[$host]" else host
        return Result.Ok("https://$shownHost$port")
    }

    /** Whether [url] is on [origin] (same scheme, host and port). */
    fun sameOrigin(url: String, origin: String): Boolean = try {
        val a = URL(url)
        val b = URL(origin)
        a.protocol.equals(b.protocol, ignoreCase = true) && a.host.equals(b.host, ignoreCase = true) && effectivePort(a) == effectivePort(b)
    } catch (_: Exception) {
        false
    }

    private fun effectivePort(u: URL): Int = if (u.port != -1) u.port else u.defaultPort
}
