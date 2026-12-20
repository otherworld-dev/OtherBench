package dev.otherworld.otherbench

import android.content.Context

/** The app's few settings, kept on this phone only (not backed up). */
class Prefs(context: Context) {
    private val sp = context.applicationContext.getSharedPreferences("otherbench", Context.MODE_PRIVATE)

    /** The server's origin, e.g. `https://pc.example:4747`, or null before it is set. */
    var server: String?
        get() = sp.getString(KEY_SERVER, null)
        set(value) = sp.edit().putString(KEY_SERVER, value).apply()

    /** The pin of the computer's key, from its QR code (`Pinning`); null trusts the phone's certificates instead. */
    var pin: String?
        get() = sp.getString(KEY_PIN, null)
        set(value) = sp.edit().putString(KEY_PIN, value).apply()

    /** "Notify this phone": the background connection for notifications. */
    var notify: Boolean
        get() = sp.getBoolean(KEY_NOTIFY, true)
        set(value) = sp.edit().putBoolean(KEY_NOTIFY, value).apply()

    var approvals: Boolean
        get() = sp.getBoolean(KEY_APPROVALS, true)
        set(value) = sp.edit().putBoolean(KEY_APPROVALS, value).apply()

    var replies: Boolean
        get() = sp.getBoolean(KEY_REPLIES, true)
        set(value) = sp.edit().putBoolean(KEY_REPLIES, value).apply()

    var scheduled: Boolean
        get() = sp.getBoolean(KEY_SCHEDULED, true)
        set(value) = sp.edit().putBoolean(KEY_SCHEDULED, value).apply()

    private companion object {
        const val KEY_SERVER = "server"
        const val KEY_PIN = "pin"
        const val KEY_NOTIFY = "notify"
        const val KEY_APPROVALS = "approvals"
        const val KEY_REPLIES = "replies"
        const val KEY_SCHEDULED = "scheduled"
    }
}
