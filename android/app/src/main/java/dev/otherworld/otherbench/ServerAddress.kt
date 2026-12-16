package dev.otherworld.otherbench

import java.net.URI

/**
 * The OtherBench address typed on the settings screen, made into an origin
 * (`https://host[:port]`). OtherBench is always served at the root, so a path
 * is refused rather than quietly dropped, as are a user name or password in
 * the address. Only https: sign-in needs it, and the app allows nothing else.
 */
object ServerAddress {
    sealed interface Result {
        data class Ok(val origin: String) : Result
        data class Bad(val reason: String) : Result
    }

    fun parse(input: String): Result {
        val text = input.trim()
        if (text.isEmpty()) return Result.Bad("Type the address you use for OtherBench in the browser.")
        val withScheme = if ("://" in text) text else "https://$text"
        val uri = try {
            URI(withScheme)
        } catch (_: Exception) {
            return Result.Bad("That isn't a web address.")
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase() ?: return Result.Bad("That address has no server name.")
        if (uri.rawUserInfo != null) return Result.Bad("Leave the user name and password out of the address.")
        val path = uri.rawPath ?: ""
        if (path.isNotEmpty() && path != "/") return Result.Bad("Use just the server's address, without a path.")
        if (uri.rawQuery != null || uri.rawFragment != null) return Result.Bad("Use just the server's address, without anything after it.")
        if (scheme != "https") return Result.Bad("OtherBench has to be reached over https.")
        val port = if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}"
        val shownHost = if (':' in host && !host.startsWith("[")) "[$host]" else host
        return Result.Ok("$scheme://$shownHost$port")
    }

    /** Whether [url] is on [origin] (same scheme, host and port). */
    fun sameOrigin(url: String, origin: String): Boolean = try {
        val a = URI(url)
        val b = URI(origin)
        a.scheme.equals(b.scheme, ignoreCase = true) && a.host.equals(b.host, ignoreCase = true) && effectivePort(a) == effectivePort(b)
    } catch (_: Exception) {
        false
    }

    private fun effectivePort(u: URI): Int = when {
        u.port != -1 -> u.port
        u.scheme.equals("https", ignoreCase = true) -> 443
        u.scheme.equals("http", ignoreCase = true) -> 80
        else -> -1
    }
}
