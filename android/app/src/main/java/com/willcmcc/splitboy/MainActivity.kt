package com.willcmcc.splitboy

import android.app.AlertDialog
import android.Manifest
import android.app.DownloadManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Bundle
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import android.provider.Settings
import android.content.pm.PackageManager
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.setPadding
import com.willcmcc.splitboy.data.EndpointStore
import com.willcmcc.splitboy.data.SnapshotStore
import com.willcmcc.splitboy.download.NativeDownloadBridge
import com.willcmcc.splitboy.processing.ProcessingService
import com.willcmcc.splitboy.widget.WidgetUpdater
import com.willcmcc.splitboy.widget.QuickSplitWidgetProvider
import com.willcmcc.splitboy.widget.RecentSplitsWidgetProvider
import org.json.JSONObject
import java.net.URI

class MainActivity : ComponentActivity() {
    private lateinit var webView: WebView
    private lateinit var progress: ProgressBar
    private lateinit var overlay: LinearLayout
    private lateinit var overlayTitle: TextView
    private lateinit var overlayMessage: TextView
    private lateinit var overlayAction: TextView
    private lateinit var status: TextView
    private lateinit var endpointStore: EndpointStore
    private lateinit var downloadBridge: NativeDownloadBridge
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pageReady = false
    private var mainFrameFailed = false
    private var pendingStemMode: String? = null
    private var lastUserTouch = 0L
    private var processingActive = false
    private var processingRequested = false
    private var processingServiceStarted = false
    private var processingStartFailed = false
    private var pendingProcessingSnapshot: com.willcmcc.splitboy.data.SplitboySnapshot? = null
    private var activityResumed = false
    private var pendingFileResult: ActivityResult? = null

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pendingFileResult = result
        deliverPendingFileResult()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = BACKGROUND
        window.navigationBarColor = BACKGROUND
        endpointStore = EndpointStore(this)
        downloadBridge = NativeDownloadBridge(this) {
            SystemClock.elapsedRealtime() - lastUserTouch < 120_000
        }
        val root = buildLayout()
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(0, bars.top, 0, bars.bottom)
            insets
        }
        setContentView(root)
        ViewCompat.requestApplyInsets(root)
        configureWebView()
        routeIntent(intent)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    webView.canGoBack() -> webView.goBack()
                    processingActive -> moveTaskToBack(true)
                    else -> finish()
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        routeIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
        webView.onResume()
        deliverPendingFileResult()
        processingStartFailed = false
        startPendingProcessingService()
        WidgetUpdater.updateAll(this)
    }

    override fun onPause() {
        activityResumed = false
        if (!processingActive) webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        pendingFileResult = null
        downloadBridge.cancel()
        if (processingActive) ProcessingService.stop(applicationContext)
        webView.removeJavascriptInterface(BRIDGE_STATE)
        webView.removeJavascriptInterface(BRIDGE_DOWNLOADS)
        webView.destroy()
        processingActive = false
        processingRequested = false
        processingServiceStarted = false
        processingStartFailed = false
        pendingProcessingSnapshot = null
        super.onDestroy()
    }

    private fun buildLayout(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(BACKGROUND)
        }
        root.addView(buildToolbar(), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))

        val content = FrameLayout(this)
        webView = WebView(this).apply { setBackgroundColor(BACKGROUND) }
        content.addView(webView, FrameLayout.LayoutParams(-1, -1))

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            progressTintList = android.content.res.ColorStateList.valueOf(LIME)
            indeterminateTintList = android.content.res.ColorStateList.valueOf(LIME)
        }
        content.addView(progress, FrameLayout.LayoutParams(-1, dp(2), Gravity.TOP))

        overlayTitle = text("Loading Splitboy", 18f, Color.WHITE, true)
        overlayMessage = text("Preparing the local separation workspace…", 12f, MUTED, false).apply {
            gravity = Gravity.CENTER
        }
        overlayAction = text("RETRY", 12f, LIME, true).apply {
            gravity = Gravity.CENTER
            setPadding(dp(14))
            background = rounded(0x1ABE_F264, 0x66BE_F264)
            visibility = View.GONE
            setOnClickListener { loadConfiguredUrl(pendingStemMode) }
        }
        overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(32))
            setBackgroundColor(BACKGROUND)
            addView(overlayTitle)
            addView(overlayMessage, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
            addView(overlayAction, LinearLayout.LayoutParams(-2, -2).apply { topMargin = dp(18) })
        }
        content.addView(overlay, FrameLayout.LayoutParams(-1, -1))
        root.addView(content, LinearLayout.LayoutParams(-1, 0, 1f))
        return root
    }

    private fun buildToolbar(): View {
        val bar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(12), dp(8), dp(8), dp(8))
            setBackgroundColor(0xFF111114.toInt())
        }
        val mark = text("SB", 10f, BACKGROUND, true).apply {
            gravity = Gravity.CENTER
            background = rounded(LIME, LIME)
        }
        bar.addView(mark, LinearLayout.LayoutParams(dp(34), dp(34)))
        val titles = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(text("SPLITBOY", 13f, Color.WHITE, true).apply { letterSpacing = .08f })
            status = text("LOCAL STEM SEPARATION", 9f, MUTED, false)
            addView(status)
        }
        bar.addView(titles, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(10) })
        bar.addView(toolbarAction("↻") { refresh() })
        bar.addView(toolbarAction("⚙") { showSettings() }, LinearLayout.LayoutParams(dp(42), dp(42)).apply { marginStart = dp(2) })
        return bar
    }

    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        CookieManager.getInstance().setAcceptCookie(true)
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            safeBrowsingEnabled = true
            userAgentString = "$userAgentString Splitboy-Android/${BuildConfig.VERSION_NAME}"
        }
        webView.addJavascriptInterface(StateBridge(), BRIDGE_STATE)
        webView.addJavascriptInterface(downloadBridge, BRIDGE_DOWNLOADS)
        webView.setOnTouchListener { _, event ->
            if (event.action == MotionEvent.ACTION_DOWN) lastUserTouch = SystemClock.elapsedRealtime()
            false
        }
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progress.isIndeterminate = false
                progress.progress = newProgress
                progress.visibility = if (newProgress >= 100) View.GONE else View.VISIBLE
            }

            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val chooser = (fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_OPEN_DOCUMENT)).apply {
                    action = Intent.ACTION_OPEN_DOCUMENT
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "audio/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return runCatching { filePicker.launch(chooser); true }.getOrElse {
                    fileCallback = null
                    false
                }
            }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                pageReady = false
                mainFrameFailed = false
                progress.visibility = View.VISIBLE
                status.text = "LOADING LOCAL WORKSPACE"
                if (overlay.visibility == View.VISIBLE) showLoading()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (mainFrameFailed) return
                pageReady = true
                overlay.visibility = View.GONE
                status.text = if (isOnline()) "AUDIO STAYS ON THIS DEVICE" else "OFFLINE · SAVED SPLITS AVAILABLE"
                applyPendingStemMode()
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) showError(
                    if (isOnline()) "Splitboy could not load. Check the configured endpoint and try again."
                    else "You’re offline. Reconnect to load Splitboy; widget history remains cached.",
                )
                if (request?.isForMainFrame == true) mainFrameFailed = true
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: android.webkit.WebResourceResponse?,
            ) {
                if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 0) >= 400) {
                    mainFrameFailed = true
                    showError("The Splitboy endpoint returned HTTP ${errorResponse?.statusCode}. Check Settings and retry.")
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                if (sameEndpoint(uri)) return false
                startActivity(Intent(Intent.ACTION_VIEW, uri))
                return true
            }
        }
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.startsWith("blob:")) {
                Toast.makeText(this, "Preparing Splitboy download…", Toast.LENGTH_SHORT).show()
                return@setDownloadListener
            }
            runCatching {
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val request = DownloadManager.Request(Uri.parse(url))
                    .setMimeType(mimeType)
                    .addRequestHeader("User-Agent", userAgent)
                    .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
                    .setTitle(fileName)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Splitboy/$fileName")
                (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
                Toast.makeText(this, "Downloading $fileName", Toast.LENGTH_SHORT).show()
            }.onFailure { Toast.makeText(this, "Download failed: ${it.message}", Toast.LENGTH_LONG).show() }
        }
    }

    private fun routeIntent(intent: Intent) {
        val requested = intent.getStringExtra(EXTRA_STEM_MODE)?.takeIf { it == "2" || it == "4" }
        pendingStemMode = requested
        intent.removeExtra(EXTRA_STEM_MODE)
        if (pageReady && requested != null) applyPendingStemMode() else loadConfiguredUrl(requested)
    }

    private fun loadConfiguredUrl(stemMode: String?) {
        val endpoint = endpointStore.get()
        if (endpoint.isBlank()) {
            showError("Set a Splitboy HTTPS endpoint to continue.", "SETTINGS") { showSettings() }
            return
        }
        pendingStemMode = stemMode
        showLoading()
        val builder = Uri.parse(endpoint).buildUpon().appendQueryParameter("native", "1")
        stemMode?.let { builder.appendQueryParameter("stems", it) }
        builder.fragment("source")
        webView.loadUrl(builder.build().toString())
    }

    private fun applyPendingStemMode() {
        val mode = pendingStemMode ?: return
        pendingStemMode = null
        val script = "window.dispatchEvent(new CustomEvent('splitboy:set-mode',{detail:'$mode'}));" +
            "document.getElementById('source')?.scrollIntoView({behavior:'smooth',block:'start'});"
        webView.evaluateJavascript(script, null)
    }

    private fun refresh() {
        status.text = "REFRESHING"
        progress.visibility = View.VISIBLE
        if (webView.url == null) loadConfiguredUrl(pendingStemMode) else webView.reload()
    }

    private fun showSettings() {
        val field = EditText(this).apply {
            setText(endpointStore.get())
            hint = "https://app.splitboy.com"
            setSelectAllOnFocus(false)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setPadding(dp(20))
        }
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), 0, dp(20), 0)
            addView(field, LinearLayout.LayoutParams(-1, -2))
            addView(text("HOME SCREEN WIDGETS", 10f, MUTED, true).apply { letterSpacing = .12f },
                LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(18) })
            addView(widgetPinButton("ADD QUICK SPLIT", QuickSplitWidgetProvider::class.java),
                LinearLayout.LayoutParams(-1, dp(44)).apply { topMargin = dp(8) })
            addView(widgetPinButton("ADD RECENT SPLITS", RecentSplitsWidgetProvider::class.java),
                LinearLayout.LayoutParams(-1, dp(44)).apply { topMargin = dp(8) })
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("Splitboy endpoint")
            .setMessage("HTTPS is required except for localhost development. Cookies stay in this app’s private WebView storage; credentials are never compiled into the APK.")
            .setView(panel)
            .setNegativeButton("Cancel", null)
            .setNeutralButton("Use default", null)
            .setPositiveButton("Save", null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                runCatching { endpointStore.set(field.text.toString()) }
                    .onSuccess { dialog.dismiss(); loadConfiguredUrl(null) }
                    .onFailure { field.error = it.message }
            }
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                endpointStore.reset()
                dialog.dismiss()
                loadConfiguredUrl(null)
            }
        }
        dialog.show()
    }

    private fun widgetPinButton(label: String, provider: Class<*>) = text(label, 11f, LIME, true).apply {
        gravity = Gravity.CENTER
        background = rounded(0x1ABE_F264, 0x66BE_F264)
        setOnClickListener {
            val manager = AppWidgetManager.getInstance(this@MainActivity)
            if (!manager.isRequestPinAppWidgetSupported) {
                Toast.makeText(this@MainActivity, "Use your launcher’s Widgets menu to add Splitboy", Toast.LENGTH_LONG).show()
            } else {
                manager.requestPinAppWidget(ComponentName(this@MainActivity, provider), null, null)
            }
        }
    }

    private fun showLoading() {
        overlay.visibility = View.VISIBLE
        overlayTitle.text = "Loading Splitboy"
        overlayMessage.text = "Preparing the local separation workspace…"
        overlayAction.visibility = View.GONE
    }

    private fun showError(message: String, action: String = "RETRY", listener: (() -> Unit)? = null) {
        pageReady = false
        progress.visibility = View.GONE
        overlay.visibility = View.VISIBLE
        overlayTitle.text = if (isOnline()) "Couldn’t load Splitboy" else "You’re offline"
        overlayMessage.text = message
        overlayAction.text = action
        overlayAction.visibility = View.VISIBLE
        overlayAction.setOnClickListener { (listener ?: { loadConfiguredUrl(pendingStemMode) })() }
        status.text = if (isOnline()) "CONNECTION ERROR" else "OFFLINE"
    }

    private fun sameEndpoint(uri: Uri): Boolean = runCatching {
        val endpoint = URI(endpointStore.get())
        uri.scheme.equals(endpoint.scheme, true) && uri.host.equals(endpoint.host, true) &&
            (uri.port.takeIf { it >= 0 } ?: defaultPort(uri.scheme)) ==
            (endpoint.port.takeIf { it >= 0 } ?: defaultPort(endpoint.scheme))
    }.getOrDefault(false)

    private fun isOnline(): Boolean {
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val network = manager.activeNetwork ?: return false
        val caps = manager.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private inner class StateBridge {
        @JavascriptInterface
        fun beginProcessing(fileName: String) {
            val safeName = fileName.take(240).ifBlank { "Audio file" }
            runOnUiThread {
                processingActive = true
                processingRequested = true
                processingStartFailed = false
                status.text = "BACKGROUND PROCESSING READY"
                pendingProcessingSnapshot = com.willcmcc.splitboy.data.SplitboySnapshot(
                    processing = true,
                    currentFile = safeName,
                    progressMessage = "Preparing local separation",
                )
                startPendingProcessingService()
            }
        }

        @JavascriptInterface
        fun endProcessing() {
            runOnUiThread {
                processingActive = false
                processingRequested = false
                processingServiceStarted = false
                processingStartFailed = false
                pendingProcessingSnapshot = null
                ProcessingService.stop(applicationContext)
                if (!activityResumed) webView.onPause()
                status.text = if (isOnline()) "AUDIO STAYS ON THIS DEVICE" else "OFFLINE · SAVED SPLITS AVAILABLE"
            }
        }

        @JavascriptInterface
        fun updateSnapshot(raw: String) {
            if (raw.length > 128 * 1024) return
            runCatching {
                JSONObject(raw)
                val snapshot = SnapshotStore(applicationContext).save(raw)
                runOnUiThread {
                    processingActive = snapshot.processing || processingRequested
                    if (processingActive) {
                        if (processingServiceStarted) {
                            processingServiceStarted = ProcessingService.update(applicationContext, snapshot)
                        } else if (!processingStartFailed) {
                            pendingProcessingSnapshot = snapshot
                            startPendingProcessingService()
                        }
                        status.text = if (processingServiceStarted) {
                            "PROCESSING · SAFE TO BACKGROUND"
                        } else {
                            "KEEP SPLITBOY OPEN · BACKGROUND START PENDING"
                        }
                    } else {
                        processingRequested = false
                        processingServiceStarted = false
                        processingStartFailed = false
                        pendingProcessingSnapshot = null
                        ProcessingService.stop(applicationContext)
                        if (!activityResumed) webView.onPause()
                    }
                    WidgetUpdater.updateAll(applicationContext)
                }
            }
        }
    }

    private fun startPendingProcessingService() {
        val snapshot = pendingProcessingSnapshot ?: return
        if (!processingRequested || processingServiceStarted || processingStartFailed || !activityResumed) return
        runCatching { ProcessingService.start(applicationContext, snapshot) }
            .onSuccess {
                processingServiceStarted = true
                pendingProcessingSnapshot = null
                if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                ) {
                    notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
            .onFailure {
                processingStartFailed = true
                status.text = "KEEP SPLITBOY OPEN · BACKGROUND START BLOCKED"
                Toast.makeText(this, "Keep Splitboy open and try the split again", Toast.LENGTH_LONG).show()
            }
    }

    private fun deliverPendingFileResult() {
        val result = pendingFileResult ?: return
        if (!activityResumed) return
        pendingFileResult = null
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileCallback = null
    }

    private fun toolbarAction(label: String, listener: () -> Unit) = text(label, 21f, 0xFFA1A1AA.toInt(), false).apply {
        gravity = Gravity.CENTER
        setOnClickListener { listener() }
    }.also { it.layoutParams = LinearLayout.LayoutParams(dp(42), dp(42)) }

    private fun text(value: String, size: Float, color: Int, bold: Boolean) = TextView(this).apply {
        text = value
        textSize = size
        setTextColor(color)
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
    }

    private fun rounded(fill: Int, stroke: Int) = GradientDrawable().apply {
        color = android.content.res.ColorStateList.valueOf(fill)
        cornerRadius = dp(9).toFloat()
        setStroke(dp(1), stroke)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun defaultPort(scheme: String?): Int = if (scheme.equals("https", true)) 443 else 80

    companion object {
        const val EXTRA_STEM_MODE = "stem_mode"
        private const val BRIDGE_STATE = "SplitboyAndroid"
        private const val BRIDGE_DOWNLOADS = "SplitboyDownloads"
        private val BACKGROUND = Color.rgb(9, 9, 11)
        private val LIME = Color.rgb(190, 242, 100)
        private val MUTED = Color.rgb(113, 113, 122)
    }
}
