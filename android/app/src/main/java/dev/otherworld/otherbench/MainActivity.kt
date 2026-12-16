package dev.otherworld.otherbench

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.otherworld.otherbench.notify.NotifyService
import dev.otherworld.otherbench.notify.NotifyStatus
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The app: OtherBench's own web UI, from the server set in the settings,
 * full screen in a WebView. The sign-in cookie lives in the WebView, so the
 * app stays signed in like a browser with "Keep me signed in". Links to other
 * sites open in the phone's browser; the back button goes back in the page,
 * then puts the app in the background rather than closing it.
 */
class MainActivity : ComponentActivity() {
    private lateinit var prefs: Prefs
    private lateinit var web: WebView
    private lateinit var errorView: View
    private lateinit var errorText: TextView
    private var origin: String = ""
    private var filePick: ValueCallback<Array<Uri>>? = null
    private var pendingMic: PermissionRequest? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        // Several files come back in ClipData, which parseResult doesn't read.
        val clip = result.data?.clipData
        val picked = if (result.resultCode == RESULT_OK && clip != null && clip.itemCount > 0) {
            Array(clip.itemCount) { clip.getItemAt(it).uri }
        } else {
            WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        }
        filePick?.onReceiveValue(picked)
        filePick = null
    }

    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val req = pendingMic ?: return@registerForActivityResult
        pendingMic = null
        if (granted) req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else req.deny()
    }

    private val askNotify = registerForActivityResult(ActivityResultContracts.RequestPermission()) { NotifyService.sync(this, reconnect = true) }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        val server = prefs.server
        if (server == null) {
            startActivity(Intent(this, SettingsActivity::class.java).putExtra(SettingsActivity.EXTRA_FIRST_RUN, true))
            finish()
            return
        }
        origin = server
        buildViews()
        setUpWebView()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (errorView.visibility == View.GONE && web.canGoBack()) web.goBack() else moveTaskToBack(true)
            }
        })
        // A page saved for another server (the address changed, then recreate()) isn't brought back.
        if (savedInstanceState != null && savedInstanceState.getString(STATE_ORIGIN) == origin) web.restoreState(savedInstanceState)
        if (web.url == null) web.loadUrl(startUrl(intent))
        watchForSignIn()
        if (Build.VERSION.SDK_INT >= 33 && prefs.notify &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askNotify.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            NotifyService.sync(this)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!::web.isInitialized) return
        val server = prefs.server
        if (server != null && server != origin) {
            // The address changed in the settings: start again on the new server.
            recreate()
            return
        }
        if (intent.action == ACTION_OPEN_CHAT) web.loadUrl(startUrl(intent))
    }

    override fun onResume() {
        super.onResume()
        if (!::web.isInitialized) return
        if (prefs.server != origin) {
            recreate()
            return
        }
        web.onResume()
        // Signing in happens in the page; once it has, the notification connection can use the cookie.
        NotifyService.sync(this, reconnect = NotifyService.status.value is NotifyStatus.SignedOut)
    }

    override fun onPause() {
        if (::web.isInitialized) web.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::web.isInitialized) {
            web.saveState(outState)
            outState.putString(STATE_ORIGIN, origin)
        }
    }

    override fun onDestroy() {
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    /**
     * Signing in happens inside the page, which doesn't tell the app. While the
     * app is on screen and the notification connection is waiting for a
     * sign-in, look for a new sign-in cookie every few seconds (a local read,
     * no network) and start the connection as soon as there is one.
     */
    private fun watchForSignIn() {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.RESUMED) {
                var seen = Http.sessionCookie(origin)
                while (true) {
                    delay(3_000)
                    val now = Http.sessionCookie(origin)
                    if (now != null && now != seen && NotifyService.status.value is NotifyStatus.SignedOut) NotifyService.sync(this@MainActivity, reconnect = true)
                    seen = now
                }
            }
        }
    }

    /** The server's root, or the chat a notification named (the web app opens `?chat=` once its chats load). */
    private fun startUrl(intent: Intent?): String {
        val chat = intent?.takeIf { it.action == ACTION_OPEN_CHAT }?.getStringExtra(EXTRA_CHAT)
        return if (chat.isNullOrEmpty()) "$origin/" else "$origin/?chat=${Uri.encode(chat)}"
    }

    private fun buildViews() {
        val slate = ContextCompat.getColor(this, R.color.slate)
        val chalk = ContextCompat.getColor(this, R.color.chalk)
        web = WebView(this).apply { setBackgroundColor(slate) }
        errorText = TextView(this).apply {
            setTextColor(chalk)
            textSize = 16f
            gravity = Gravity.CENTER
        }
        val title = TextView(this).apply {
            text = getString(R.string.error_title)
            setTextColor(chalk)
            textSize = 20f
            gravity = Gravity.CENTER
        }
        val retry = Button(this).apply {
            text = getString(R.string.error_retry)
            setOnClickListener { showError(null); web.loadUrl(web.url?.takeIf { ServerAddress.sameOrigin(it, origin) } ?: "$origin/") }
        }
        val settings = Button(this).apply {
            text = getString(R.string.error_settings)
            setOnClickListener { openSettings() }
        }
        errorView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(slate)
            visibility = View.GONE
            val gap = { v: View -> addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = 24; gravity = Gravity.CENTER_HORIZONTAL }) }
            gap(title)
            gap(errorText)
            gap(retry)
            gap(settings)
        }
        val root = FrameLayout(this).apply {
            setBackgroundColor(slate)
            addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            addView(errorView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        // Keep the page clear of the status bar, the navigation bar, a camera cut-out and the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
    }

    private fun showError(message: String?) {
        if (message == null) {
            errorView.visibility = View.GONE
        } else {
            errorText.text = message
            errorView.visibility = View.VISIBLE
        }
    }

    private fun openSettings() {
        startActivity(Intent(this, SettingsActivity::class.java))
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUpWebView() {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = true
            userAgentString = "$userAgentString ${Http.userAgentSuffix}"
        }

        // The page's way to reach the app (packages/web/src/lib/android-app.ts), for this server's pages only.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "OtherBenchAndroid", setOf(origin)) { _, message, sourceOrigin, isMainFrame, _ ->
                if (isMainFrame && ServerAddress.sameOrigin(sourceOrigin.toString(), origin) && message.data == "open-settings") openSettings()
            }
        }

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url.toString()
                val scheme = request.url.scheme?.lowercase()
                // A frame inside the page (an artifact, the viewer) may load web pages in itself, but never
                // starts another app: a sandboxed page could otherwise launch apps over and over.
                if (!request.isForMainFrame) return scheme != "https" && scheme != "http"
                if (ServerAddress.sameOrigin(url, origin)) return false
                // Leaving OtherBench only on a tap, and only for the web, mail and phone links.
                if (request.hasGesture() && scheme in OUTSIDE_SCHEMES) openOutside(request.url)
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                if (url != null && ServerAddress.sameOrigin(url, origin)) showError(null)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                showError("${error.description}\n\n$origin\n\nIs WireGuard on, and is OtherBench running?")
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                // Never proceed past a bad certificate.
                handler.cancel()
                showError(
                    "The server's certificate isn't trusted.\n\n$origin\n\n" +
                        "If OtherBench makes its own certificate (--tls auto), open $origin/otherbench-ca.crt in the phone's browser, " +
                        "then install it in Settings → Security → Encryption & credentials → Install a certificate → CA certificate.",
                )
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filePick?.onReceiveValue(null)
                filePick = callback
                return try {
                    pickFiles.launch(params.createIntent().apply {
                        if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    })
                    true
                } catch (_: ActivityNotFoundException) {
                    filePick = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                // Only the microphone, and only for this server's own pages.
                val wantsOnlyMic = request.resources.all { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }
                if (!wantsOnlyMic || !ServerAddress.sameOrigin(request.origin.toString(), origin)) {
                    request.deny()
                    return
                }
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    pendingMic?.deny()
                    pendingMic = request
                    askMic.launch(Manifest.permission.RECORD_AUDIO)
                }
            }
        }

        web.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            val scheme = Uri.parse(url).scheme?.lowercase()
            if (scheme == "blob" || scheme == "data") {
                Toast.makeText(this, "The app can't save this yet. Open OtherBench in a browser to download it.", Toast.LENGTH_LONG).show()
                return@setDownloadListener
            }
            if (!ServerAddress.sameOrigin(url, origin)) {
                Toast.makeText(this, "That download is from another site, so the app doesn't save it.", Toast.LENGTH_LONG).show()
                return@setDownloadListener
            }
            // The listener can't tell which frame asked, and the download goes with this phone's sign-in,
            // so a page shown in the viewer could otherwise save the server's data to Downloads unasked.
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType)
            AlertDialog.Builder(this)
                .setTitle("Download $name?")
                .setMessage("It is saved in this phone's Downloads folder.")
                .setPositiveButton("Download") { _, _ -> download(url, userAgent, mimeType, name) }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    private fun download(url: String, userAgent: String, mimeType: String?, name: String) {
        try {
            val req = DownloadManager.Request(Uri.parse(url))
                .setMimeType(mimeType)
                .addRequestHeader("User-Agent", userAgent)
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            CookieManager.getInstance().getCookie(url)?.let { req.addRequestHeader("Cookie", it) }
            getSystemService(DownloadManager::class.java).enqueue(req)
            Toast.makeText(this, "Downloading $name", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "Couldn't start the download: ${e.message ?: e.javaClass.simpleName}", Toast.LENGTH_LONG).show()
        }
    }

    private fun openOutside(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, "No app on this phone opens that link.", Toast.LENGTH_SHORT).show()
        }
    }

    companion object {
        const val ACTION_OPEN_CHAT = "dev.otherworld.otherbench.OPEN_CHAT"
        const val EXTRA_CHAT = "chat"
        private const val STATE_ORIGIN = "origin"
        private val OUTSIDE_SCHEMES = setOf("https", "http", "mailto", "tel")
    }
}
