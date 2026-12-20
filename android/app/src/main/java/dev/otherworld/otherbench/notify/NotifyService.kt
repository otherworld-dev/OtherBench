package dev.otherworld.otherbench.notify

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.otherworld.otherbench.Http
import dev.otherworld.otherbench.MainActivity
import dev.otherworld.otherbench.OtherBenchApp
import dev.otherworld.otherbench.Prefs
import dev.otherworld.otherbench.R
import dev.otherworld.otherbench.SettingsActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.Request
import java.io.IOException

/** What the notification connection is doing, shown in its own note and on the settings screen. */
sealed interface NotifyStatus {
    data object Off : NotifyStatus
    data object Connecting : NotifyStatus
    data object Listening : NotifyStatus
    data object SignedOut : NotifyStatus
    data class Retrying(val reason: String) : NotifyStatus
}

/**
 * Holds one connection to the server's `/api/push/stream` and turns each
 * `push` event into a notification. A foreground service, because Android
 * stops ordinary background work; nothing goes through Google. It signs in
 * with the WebView's own sign-in cookie, so it works once the app is signed
 * in, and stops getting anything when the phone is signed out (the server
 * ends the stream). While the app is on screen the page tells the server so,
 * and the server sends nothing then.
 */
class NotifyService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var loop: Job? = null
    private val wake = Channel<Unit>(Channel.CONFLATED)
    @Volatile private var call: Call? = null
    private lateinit var prefs: Prefs
    @Volatile private var rejectedCookie: String? = null
    /** Set when the service is ending, so a connection opened in the meantime is closed rather than kept. */
    @Volatile private var stopped = false
    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        // A network came (WireGuard up, Wi-Fi back): try again now rather than at the end of the wait.
        override fun onAvailable(network: Network) {
            wake.trySend(Unit)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        prefs = Prefs(this)
        ServiceCompat.startForeground(
            this,
            CONNECTION_ID,
            connectionNotification(NotifyStatus.Connecting),
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(netCallback)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // startForeground has run in onCreate, so stopping here is always allowed (see sync).
        if (intent?.action == ACTION_STOP || !shouldRun(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_RECONNECT) {
            call?.cancel()
            wake.trySend(Unit)
        }
        if (loop == null) loop = scope.launch { run() }
        return START_STICKY
    }

    override fun onDestroy() {
        stopped = true
        running = false
        startRequested = false
        runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(netCallback) }
        call?.cancel()
        scope.cancel()
        setStatus(NotifyStatus.Off, notify = false)
        super.onDestroy()
    }

    private suspend fun run() {
        val backoff = Backoff()
        while (scope.isActive && !stopped) {
            try {
                val origin = prefs.server ?: return
                val cookie = withContext(Dispatchers.Main) { Http.sessionCookie(origin) }
                // A cookie the server already refused isn't tried again until the page signs in afresh.
                if (cookie == null || cookie == rejectedCookie) {
                    setStatus(NotifyStatus.SignedOut)
                    pause(SIGNED_OUT_RECHECK_MS)
                    continue
                }
                setStatus(NotifyStatus.Connecting)
                val outcome = try {
                    listen(origin, cookie, backoff)
                } catch (e: IOException) {
                    e.message ?: "the connection dropped"
                }
                if (stopped) return
                if (outcome == SIGNED_OUT) {
                    rejectedCookie = cookie
                    setStatus(NotifyStatus.SignedOut)
                    pause(SIGNED_OUT_RECHECK_MS)
                } else {
                    setStatus(NotifyStatus.Retrying(outcome))
                    pause(backoff.nextDelay())
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Anything else (the WebView being updated, say) must not take the app down and,
                // with START_STICKY, into a crash loop: wait and try again.
                setStatus(NotifyStatus.Retrying(e.message ?: e.javaClass.simpleName))
                pause(backoff.nextDelay())
            }
        }
    }

    /** Waits [ms], or less if something asks for a reconnect. */
    private suspend fun pause(ms: Long) {
        withTimeoutOrNull(ms) { wake.receive() }
    }

    /** Reads the stream until it ends. Returns why it ended. */
    private fun listen(origin: String, cookie: String, backoff: Backoff): String {
        val q = "approvals=${bit(prefs.approvals)}&replies=${bit(prefs.replies)}&scheduled=${bit(prefs.scheduled)}"
        val request = Request.Builder()
            .url("$origin/api/push/stream?$q")
            .header("Cookie", cookie)
            .header("Accept", "text/event-stream")
            .header("User-Agent", "OtherBench app ${Http.userAgentSuffix} (Android ${Build.VERSION.RELEASE})")
            .build()
        // The server sends a keepalive every 25 s, so 90 s of silence means the connection is gone.
        val c = Http.streamClient(prefs.pin).newCall(request)
        call = c
        if (stopped) {
            c.cancel()
            return "stopped"
        }
        c.execute().use { res ->
            if (res.code == 401 || res.code == 409) return SIGNED_OUT
            if (!res.isSuccessful) return "the server answered ${res.code}"
            val source = res.body?.source() ?: return "the server sent nothing"
            val parser = SseParser()
            while (true) {
                if (stopped) return "stopped"
                val line = source.readUtf8Line() ?: return "the server closed the connection"
                val event = parser.feed(line) ?: continue
                when (event.event) {
                    "hello" -> {
                        backoff.reset()
                        setStatus(NotifyStatus.Listening)
                    }
                    "push" -> parsePush(event.data)?.let { show(it) }
                }
            }
        }
    }

    private fun show(p: PushPayload) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED && Build.VERSION.SDK_INT >= 33) return
        val channel = when (p.kind) {
            "reply" -> OtherBenchApp.CHANNEL_REPLIES
            "scheduled" -> OtherBenchApp.CHANNEL_SCHEDULED
            else -> OtherBenchApp.CHANNEL_APPROVALS
        }
        val open = Intent(this, MainActivity::class.java)
            .setAction(MainActivity.ACTION_OPEN_CHAT)
            .putExtra(MainActivity.EXTRA_CHAT, p.chatId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val tap = PendingIntent.getActivity(this, p.tag.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(this, R.color.amber))
            .setContentTitle(p.title)
            .setContentText(p.body)
            .setContentIntent(tap)
            .setAutoCancel(true)
            // The lock screen shows only that something is waiting; the chat title shows once unlocked.
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(this, channel)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setColor(ContextCompat.getColor(this, R.color.amber))
                    .setContentTitle(getString(R.string.app_name))
                    .setContentText(getString(R.string.public_text))
                    .build(),
            )
            .setCategory(if (p.kind == "reply" || p.kind == "scheduled") NotificationCompat.CATEGORY_STATUS else NotificationCompat.CATEGORY_REMINDER)
            .build()
        NotificationManagerCompat.from(this).notify(p.tag, TAG_ID, n)
    }

    private fun setStatus(s: NotifyStatus, notify: Boolean = true) {
        _status.value = s
        if (!notify) return
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        NotificationManagerCompat.from(this).notify(CONNECTION_ID, connectionNotification(s))
    }

    private fun connectionNotification(s: NotifyStatus): Notification {
        val text = when (s) {
            NotifyStatus.Listening -> getString(R.string.connection_listening)
            NotifyStatus.SignedOut -> getString(R.string.connection_signed_out)
            is NotifyStatus.Retrying -> getString(R.string.connection_retrying)
            else -> getString(R.string.connection_connecting)
        }
        val openApp = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
        val settings = PendingIntent.getActivity(this, 1, Intent(this, SettingsActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, OtherBenchApp.CHANNEL_CONNECTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentText(text)
            .setContentIntent(openApp)
            .addAction(0, getString(R.string.connection_settings), settings)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
    }

    companion object {
        const val ACTION_RECONNECT = "dev.otherworld.otherbench.RECONNECT"
        private const val ACTION_STOP = "dev.otherworld.otherbench.STOP"
        @Volatile private var running = false
        @Volatile private var startRequested = false
        private const val CONNECTION_ID = 1
        private const val TAG_ID = 2
        private const val SIGNED_OUT = "signed out"
        private const val SIGNED_OUT_RECHECK_MS = 60_000L

        private val _status = MutableStateFlow<NotifyStatus>(NotifyStatus.Off)
        val status: StateFlow<NotifyStatus> = _status

        private fun bit(b: Boolean) = if (b) "1" else "0"

        /**
         * Whether the connection should be held: notifications on, a server set, and Android letting
         * the app post them (no point keeping a connection whose notifications can't be shown).
         */
        fun shouldRun(context: Context): Boolean {
            val prefs = Prefs(context)
            if (!prefs.notify || prefs.server == null) return false
            return Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        }

        /** Starts (or nudges) the service when it should run; stops it otherwise. */
        fun sync(context: Context, reconnect: Boolean = false) {
            val intent = Intent(context, NotifyService::class.java)
            if (shouldRun(context)) {
                if (reconnect) intent.action = ACTION_RECONNECT
                startRequested = true
                ContextCompat.startForegroundService(context, intent)
            } else if (running || startRequested) {
                // Not stopService: a service asked for with startForegroundService has to reach
                // startForeground first, or Android ends the app. It stops itself in onStartCommand.
                intent.action = ACTION_STOP
                ContextCompat.startForegroundService(context, intent)
            }
        }
    }
}
