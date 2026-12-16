package dev.otherworld.otherbench

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import dev.otherworld.otherbench.notify.NotifyService
import dev.otherworld.otherbench.notify.NotifyStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import javax.net.ssl.SSLException

/**
 * The app's own settings: the server address (checked before it is saved)
 * and notifications. Opened on first start, from the error screen, from the
 * connection notification, and from Settings → Notifications in the page.
 */
class SettingsActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val firstRun = intent.getBooleanExtra(EXTRA_FIRST_RUN, false)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = Amber, onPrimary = Slate, background = Slate, surface = Slate)) {
                Surface(Modifier.fillMaxSize()) {
                    SettingsScreen(firstRun = firstRun, onSaved = { openApp() })
                }
            }
        }
    }

    private fun openApp() {
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
        finish()
    }

    companion object {
        const val EXTRA_FIRST_RUN = "first_run"
        private val Amber = Color(0xFFD89B3E)
        private val Slate = Color(0xFF1E2124)
    }
}

/** Asks the server's `/api/health`, the one route that needs no sign-in. Returns null when it answered as OtherBench. */
private suspend fun checkServer(origin: String): String? = withContext(Dispatchers.IO) {
    try {
        Http.client.newCall(Request.Builder().url("$origin/api/health").build()).execute().use { res ->
            val body = res.body?.string().orEmpty()
            when {
                res.code in 300..399 -> "The server sent the app somewhere else (${res.code}). Use the address it ends up at."
                !res.isSuccessful -> "The server answered ${res.code}. Is that OtherBench?"
                "\"status\":\"ok\"" !in body -> "Something answered, but it isn't OtherBench."
                else -> null
            }
        }
    } catch (e: SSLException) {
        "The server's certificate isn't trusted (${e.message}). If OtherBench makes its own (--tls auto), open $origin/otherbench-ca.crt in the phone's browser and install it as a CA certificate in the phone's security settings."
    } catch (e: Exception) {
        "Couldn't reach it: ${e.message ?: e.javaClass.simpleName}. Is WireGuard on, and is OtherBench running with remote access?"
    }
}

@Composable
private fun SettingsScreen(firstRun: Boolean, onSaved: () -> Unit) {
    val context = LocalContext.current
    val prefs = remember { Prefs(context) }
    val scope = rememberCoroutineScope()
    var address by remember { mutableStateOf(prefs.server.orEmpty()) }
    var problem by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    var notify by remember { mutableStateOf(prefs.notify) }
    var approvals by remember { mutableStateOf(prefs.approvals) }
    var replies by remember { mutableStateOf(prefs.replies) }
    var scheduled by remember { mutableStateOf(prefs.scheduled) }
    val status by NotifyService.status.collectAsState()

    val askNotify = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) problem = "Android is blocking notifications for OtherBench. Allow them in the phone's app settings."
        NotifyService.sync(context, reconnect = true)
    }

    fun save() {
        problem = null
        when (val parsed = ServerAddress.parse(address)) {
            is ServerAddress.Result.Bad -> problem = parsed.reason
            is ServerAddress.Result.Ok -> {
                checking = true
                scope.launch {
                    val trouble = checkServer(parsed.origin)
                    checking = false
                    if (trouble != null) {
                        problem = trouble
                    } else {
                        prefs.server = parsed.origin
                        address = parsed.origin
                        NotifyService.sync(context, reconnect = true)
                        onSaved()
                    }
                }
            }
        }
    }

    fun notifyChanged() {
        prefs.notify = notify
        prefs.approvals = approvals
        prefs.replies = replies
        prefs.scheduled = scheduled
        if (notify && Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            NotifyService.sync(context, reconnect = true)
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .safeDrawingPadding()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(if (firstRun) "Welcome to OtherBench" else "OtherBench settings", style = MaterialTheme.typography.headlineSmall)
        Text(
            "Type the address you use for OtherBench in the browser. It must be https, and OtherBench must be running with remote access (otherbench serve --public-url). Away from home, WireGuard has to be on.",
            style = MaterialTheme.typography.bodyMedium,
        )
        OutlinedTextField(
            value = address,
            onValueChange = { address = it; problem = null },
            label = { Text("Server address") },
            placeholder = { Text("https://my-pc.example:4747") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onGo = { if (!checking) save() }),
            modifier = Modifier.fillMaxWidth().testTag("address"),
        )
        Button(onClick = { save() }, enabled = !checking && address.isNotBlank(), modifier = Modifier.fillMaxWidth().testTag("save")) {
            Text(if (checking) "Checking…" else if (firstRun) "Connect" else "Check and save")
        }
        problem?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("problem")) }

        HorizontalDivider()

        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Notify this phone", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            Switch(checked = notify, onCheckedChange = { notify = it; notifyChanged() }, modifier = Modifier.testTag("notify"))
        }
        Text(
            "Tells you when something needs you, even with the app closed. It holds only the chat title and what is waiting. Android shows a small note while it listens; you can hide that note in the phone's notification settings for OtherBench (the \"Connection\" kind).",
            style = MaterialTheme.typography.bodySmall,
        )
        if (notify) {
            CheckRow("Approvals, questions and plans", approvals) { approvals = it; notifyChanged() }
            CheckRow("Replies finished", replies) { replies = it; notifyChanged() }
            CheckRow("Scheduled runs", scheduled) { scheduled = it; notifyChanged() }
            val blocked = Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            Text(
                if (blocked) "Now: Android is blocking notifications for OtherBench, so the app isn't listening. Allow them in the phone's app settings." else "Now: ${statusText(status)}",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.testTag("status"),
            )
            val power = remember { context.getSystemService(PowerManager::class.java) }
            if (power != null && !power.isIgnoringBatteryOptimizations(context.packageName)) {
                Text(
                    "Android may pause the connection to save battery, so notifications can come late. To stop that, set OtherBench to \"Unrestricted\" battery use.",
                    style = MaterialTheme.typography.bodySmall,
                )
                OutlinedButton(onClick = { runCatching { context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) } }) {
                    Text("Battery settings")
                }
            }
        }

        HorizontalDivider()
        Text("Version ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun CheckRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Checkbox(checked = checked, onCheckedChange = onChange)
        Text(label)
    }
}

private fun statusText(s: NotifyStatus): String = when (s) {
    NotifyStatus.Off -> "not running"
    NotifyStatus.Connecting -> "connecting"
    NotifyStatus.Listening -> "listening"
    NotifyStatus.SignedOut -> "not signed in. Sign in in the app first."
    is NotifyStatus.Retrying -> "can't reach OtherBench (${s.reason}). Trying again."
}
