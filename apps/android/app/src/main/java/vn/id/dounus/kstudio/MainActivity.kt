package vn.id.dounus.kstudio

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipDescription
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.text.TextUtils
import android.util.Base64
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ContentInfoCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.inputmethod.EditorInfoCompat
import androidx.core.view.inputmethod.InputConnectionCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @Volatile
    private var currentUrl: String? = null

    @Volatile
    private var webBridgeReady = false

    @Volatile
    private var webPageReady = false

    @Volatile
    private var pendingOpenUrl: String? = null

    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val pendingNativePayloads = ArrayDeque<String>()

    private val studioHost: String = Uri.parse(BuildConfig.STUDIO_URL).host.orEmpty()

    private class RichPasteWebView(context: Context) : WebView(context) {
        override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
            val base = super.onCreateInputConnection(outAttrs) ?: return null
            val existing = EditorInfoCompat.getContentMimeTypes(outAttrs)
            val merged = (existing.asList() + IMAGE_MIME_TYPES).distinct().toTypedArray()
            EditorInfoCompat.setContentMimeTypes(outAttrs, merged)
            return InputConnectionCompat.createWrapper(this, base, outAttrs)
        }
    }

    private fun isStudioOrigin(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val u = Uri.parse(url)
        return u.scheme.equals("https", ignoreCase = true) &&
            u.host.equals(studioHost, ignoreCase = true)
    }

    /** JS bridge consumed by apps/web/src/lib/notifications.ts and ChatComposer.tsx. */
    inner class Bridge {
        @JavascriptInterface
        fun getFcmToken(): String {
            if (!isStudioOrigin(currentUrl)) return ""
            return getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_TOKEN, "") ?: ""
        }

        @JavascriptInterface
        fun getDeviceLabel(): String = "${Build.MANUFACTURER} ${Build.MODEL} (app)"

        @JavascriptInterface
        fun onWebImageBridgeReady() {
            if (!isStudioOrigin(currentUrl)) return
            webView.post {
                if (!isStudioOrigin(webView.url)) return@post
                webBridgeReady = true
                flushPendingNativePayloads()
            }
        }

        @JavascriptInterface
        fun onDoorSnapshot(snapshotJson: String) {
            if (!isStudioOrigin(currentUrl)) return
            DoorWidgetProvider.updateFromSnapshotJson(applicationContext, snapshotJson)
        }

        @JavascriptInterface
        fun getWidgetScenes(): String {
            if (!isStudioOrigin(currentUrl)) return ""
            return DoorSceneStore.loadRawJson(applicationContext)
        }

        @JavascriptInterface
        fun saveWidgetScenes(configJson: String): Boolean {
            if (!isStudioOrigin(currentUrl)) return false
            val ok = DoorSceneStore.saveRawJson(applicationContext, configJson)
            if (ok) {
                DoorWidgetStore.clearPendingConfirm(applicationContext)
                DoorWidgetProvider.renderAll(applicationContext)
            }
            return ok
        }

        @JavascriptInterface
        fun resetWidgetScenes(): String {
            if (!isStudioOrigin(currentUrl)) return ""
            val json = DoorSceneStore.reset(applicationContext)
            DoorWidgetStore.clearPendingConfirm(applicationContext)
            DoorWidgetProvider.renderAll(applicationContext)
            return json
        }

        @JavascriptInterface
        fun runWidgetScene(sceneId: String): Boolean {
            if (!isStudioOrigin(currentUrl)) return false
            val scene = DoorSceneStore.findScene(applicationContext, sceneId) ?: return false
            ScenePipelineService.cancelRunning(applicationContext)
            val immediate = scene.immediateLaunch()
            val hasMoreWork = !(scene.steps.size == 1 && immediate != null)
            if (hasMoreWork) {
                ScenePipelineService.startScene(
                    context = this@MainActivity,
                    sceneId = scene.id,
                    skipImmediateLaunch = immediate != null,
                )
            }
            when (immediate) {
                is DoorScene.ImmediateLaunch.App -> {
                    runOnUiThread {
                        try {
                            val launch = packageManager.getLaunchIntentForPackage(immediate.packageName)
                            if (launch != null) {
                                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
                                startActivity(launch)
                            }
                        } catch (_: Exception) {
                            // App unavailable or uninstalled
                        }
                    }
                }
                is DoorScene.ImmediateLaunch.KStudio -> {
                    val safePath = DoorSceneJson.sanitizeKStudioPath(immediate.path) ?: "/smart-home"
                    webView.post {
                        if (!isStudioOrigin(webView.url)) return@post
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('studio-open-url', { detail: ${JSONObject.quote(safePath)} }))",
                            null,
                        )
                    }
                }
                null -> Unit
            }
            return true
        }

        @JavascriptInterface
        fun listInstalledApps(): String {
            if (!isStudioOrigin(currentUrl)) return "[]"
            val pm = packageManager
            val queryIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(queryIntent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(queryIntent, 0)
            }
            val seen = HashSet<String>()
            val items = ArrayList<Pair<String, String>>(resolved.size)
            for (ri in resolved) {
                val pkg = ri.activityInfo?.packageName?.trim().orEmpty()
                if (pkg.isEmpty() || pkg == packageName || !seen.add(pkg)) continue
                val label = try {
                    ri.loadLabel(pm).toString().trim().ifEmpty { pkg }
                } catch (_: Exception) {
                    pkg
                }
                items.add(pkg to label)
            }
            items.sortWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.second })
            val arr = JSONArray()
            for ((pkg, label) in items) {
                arr.put(
                    JSONObject().apply {
                        put("packageName", pkg)
                        put("label", label)
                    },
                )
            }
            return arr.toString()
        }

        @JavascriptInterface
        fun supportsOpenKStudio(): Boolean = isStudioOrigin(currentUrl)

        @JavascriptInterface
        fun saveDataUrlImage(filename: String, dataUrl: String): Boolean {
            if (!isStudioOrigin(currentUrl)) return false
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
            val prefix = "data:image/png;base64,"
            if (!dataUrl.startsWith(prefix)) return false
            val b64 = dataUrl.substring(prefix.length)
            if (b64.isEmpty() || b64.length > 14_000_000) return false
            val bytes = try {
                Base64.decode(b64, Base64.DEFAULT)
            } catch (_: IllegalArgumentException) {
                return false
            }
            if (bytes.isEmpty() || bytes.size > MAX_NATIVE_IMAGE_BYTES) return false

            val sanitized = filename.trim().replace(Regex("[^a-zA-Z0-9._-]"), "_")
            val finalName = if (sanitized.isEmpty()) {
                "camera-${System.currentTimeMillis()}.png"
            } else if (sanitized.endsWith(".png", ignoreCase = true)) {
                sanitized
            } else {
                "$sanitized.png"
            }

            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, finalName)
                put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/KStudio")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val resolver = applicationContext.contentResolver
            val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return false
            return try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                } ?: throw IllegalStateException("Unable to open MediaStore stream")
                val doneValues = ContentValues().apply {
                    put(MediaStore.Images.Media.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
                true
            } catch (_: Exception) {
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {
                    // Ignore cleanup failure
                }
                false
            }
        }

        @JavascriptInterface
        fun canDrawOverlays(): Boolean {
            if (!isStudioOrigin(currentUrl)) return false
            return Settings.canDrawOverlays(this@MainActivity)
        }

        @JavascriptInterface
        fun requestOverlayPermission() {
            if (!isStudioOrigin(currentUrl)) return
            if (!Settings.canDrawOverlays(this@MainActivity)) {
                runOnUiThread {
                    try {
                        startActivity(
                            Intent(
                                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                Uri.parse("package:$packageName"),
                            ),
                        )
                    } catch (_: Exception) {
                        // Ignore if settings page unavailable
                    }
                }
            }
        }
    }

    private data class PendingNativeUri(
        val pfd: ParcelFileDescriptor,
        val name: String,
        val mimeType: String,
    )

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#09090b"))
        }
        webView = RichPasteWebView(this)
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }
        webView.addJavascriptInterface(Bridge(), "TokenStudioAndroid")

        ViewCompat.setOnReceiveContentListener(webView, IMAGE_MIME_TYPES) { _, payload ->
            handleReceiveContent(payload)
        }

        webView.setDownloadListener { url, _, _, _, _ ->
            val uri = Uri.parse(url)
            val scheme = uri.scheme.orEmpty()
            if (scheme.equals("http", ignoreCase = true) || scheme.equals("https", ignoreCase = true)) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: ActivityNotFoundException) {
                    // Ignore if no browser/downloader can handle the URL
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme.orEmpty()
                val host = request.url.host.orEmpty()
                val internal = scheme.equals("https", ignoreCase = true) && (
                    host.equals(studioHost, ignoreCase = true) ||
                        host.endsWith(".cloudflareaccess.com", ignoreCase = true) ||
                        host.equals("accounts.google.com", ignoreCase = true)
                    )
                if (internal) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                } catch (_: ActivityNotFoundException) {
                    // Ignore unsupported external schemes
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                currentUrl = url
                webBridgeReady = false
                webPageReady = false
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                currentUrl = url
            }

            override fun onPageFinished(view: WebView, url: String?) {
                currentUrl = url
                CookieManager.getInstance().flush()
                if (isStudioOrigin(url)) {
                    webPageReady = true
                    pushCachedToken()
                    val queued = pendingOpenUrl
                    if (queued != null) {
                        pendingOpenUrl = null
                        webView.post {
                            if (!isStudioOrigin(webView.url)) return@post
                            webView.evaluateJavascript(
                                "window.dispatchEvent(new CustomEvent('studio-open-url', { detail: ${JSONObject.quote(queued)} }))",
                                null,
                            )
                        }
                    }
                    if (DoorWidgetProvider.hasWidgets(applicationContext) &&
                        (DoorWidgetStore.load(applicationContext).authRequired ||
                            DoorWidgetStore.needsAutoRefresh(applicationContext))
                    ) {
                        DoorWidgetProvider.refreshAllAsync(applicationContext)
                    }
                }
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (!request.isForMainFrame) return
                currentUrl = null
                webBridgeReady = false
                webPageReady = false
                val retryUrl = JSONObject.quote(BuildConfig.STUDIO_URL)
                val desc = TextUtils.htmlEncode(error.description?.toString().orEmpty())
                val html = """
                    <!doctype html>
                    <html><head><meta name="viewport" content="width=device-width,initial-scale=1">
                    <style>
                      body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#09090b;color:#a1a1aa;font-family:sans-serif;padding:24px;text-align:center;}
                      h2{margin:0;color:#f4f4f6;font-size:17px;font-weight:600;}
                      p{margin:0;font-size:13px;max-width:300px;line-height:1.5;}
                      button{margin-top:6px;padding:10px 20px;border:0;border-radius:9999px;background:#cabca5;color:#09090b;font-weight:600;font-size:14px;}
                    </style></head>
                    <body>
                      <h2>Không kết nối được K Studio</h2>
                      <p>$desc</p>
                      <button onclick="location.replace($retryUrl)">Thử lại</button>
                    </body></html>
                """.trimIndent()
                view.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    val intent = params.createIntent()
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_FILE)
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        StudioMessagingService.ensureChannel(this)
        ScenePipelineService.ensureChannels(this)
        StudioMessagingService.onTokenRefreshed = { pushCachedToken() }
        requestNotificationPermission()
        initFcm()
        webView.loadUrl(resolveTarget(intent))
        handleShareIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        if (isStudioOrigin(currentUrl)) pushCachedToken()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShareIntent(intent)
        val safePath = DoorSceneJson.sanitizeKStudioPath(intent.getStringExtra(EXTRA_URL)) ?: return
        if (webPageReady && isStudioOrigin(currentUrl)) {
            webView.post {
                if (!isStudioOrigin(webView.url)) return@post
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('studio-open-url', { detail: ${JSONObject.quote(safePath)} }))",
                    null,
                )
            }
        } else if (isStudioOrigin(currentUrl)) {
            pendingOpenUrl = safePath
        } else {
            webView.loadUrl(BuildConfig.STUDIO_URL.trimEnd('/') + safePath)
        }
    }

    private fun handleReceiveContent(payload: ContentInfoCompat): ContentInfoCompat? {
        val clip = payload.clip
        val imageUris = ArrayList<Uri>()
        var hasNonImage = false
        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i)
            val uri = item.uri
            if (uri != null && isImageUri(uri, clip.description)) {
                imageUris.add(uri)
            } else {
                hasNonImage = true
            }
        }
        if (imageUris.isNotEmpty()) {
            dispatchNativeImageUris(imageUris)
        }
        return if (!hasNonImage && imageUris.isNotEmpty()) null else payload
    }

    private fun handleShareIntent(intent: Intent?) {
        if (intent == null) return
        val action = intent.action ?: return
        val uris = ArrayList<Uri>()
        when (action) {
            Intent.ACTION_SEND -> {
                val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (uri != null && isImageUri(uri, intentType = intent.type)) {
                    uris.add(uri)
                }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (list != null) {
                    for (uri in list) {
                        if (uri != null && isImageUri(uri, intentType = intent.type)) {
                            uris.add(uri)
                        }
                    }
                }
            }
        }
        if (uris.isNotEmpty()) {
            dispatchNativeImageUris(uris)
        }
    }

    private fun hasImageMime(desc: ClipDescription?): Boolean {
        if (desc == null) return false
        if (desc.hasMimeType("image/*")) return true
        for (i in 0 until desc.mimeTypeCount) {
            if (desc.getMimeType(i).startsWith("image/", ignoreCase = true)) return true
        }
        return false
    }

    private fun isImageUri(uri: Uri, desc: ClipDescription? = null, intentType: String? = null): Boolean {
        val mime = try {
            contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        if (mime != null) return mime.startsWith("image/", ignoreCase = true)
        if (hasImageMime(desc)) return true
        if (!intentType.isNullOrBlank() && intentType.startsWith("image/", ignoreCase = true)) return true
        return false
    }

    private fun resolveMimeType(uri: Uri): String {
        val raw = try {
            contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        if (!raw.isNullOrBlank() && raw.startsWith("image/", ignoreCase = true) && raw != "image/*") {
            return raw.lowercase()
        }
        return "image/png"
    }

    private fun queryDisplayName(uri: Uri, mimeType: String): String {
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && cursor.moveToFirst()) {
                    val name = cursor.getString(idx)?.trim()
                    if (!name.isNullOrEmpty()) return name
                }
            }
        } catch (_: Exception) {
            // Fall back to generated filename
        }
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)?.takeIf { it.isNotBlank() }
            ?: mimeType.substringAfter('/', "png").replace("jpeg", "jpg")
        return "android-image-${System.currentTimeMillis()}.$ext"
    }

    private fun dispatchNativeImageUris(uris: List<Uri>) {
        val opened = ArrayList<PendingNativeUri>(uris.size)
        for (uri in uris) {
            val pfd = try {
                contentResolver.openFileDescriptor(uri, "r")
            } catch (_: Exception) {
                null
            } ?: continue
            val mime = resolveMimeType(uri)
            val name = queryDisplayName(uri, mime)
            opened.add(PendingNativeUri(pfd, name, mime))
        }
        if (opened.isEmpty()) return

        try {
            ioExecutor.execute {
                for (item in opened) {
                    val bytes = try {
                        readFdBytesCapped(item.pfd, MAX_NATIVE_IMAGE_BYTES)
                    } catch (_: Exception) {
                        null
                    }
                    if (bytes == null) continue

                    val jsonStr = JSONObject().apply {
                        put("name", item.name)
                        put("mimeType", item.mimeType)
                        put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    }.toString()

                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            deliverNativeImagePayload(jsonStr)
                        }
                    }
                }
            }
        } catch (_: Exception) {
            for (item in opened) {
                try {
                    item.pfd.close()
                } catch (_: Exception) {
                    // Ignore
                }
            }
        }
    }

    private fun deliverNativeImagePayload(jsonStr: String) {
        if (webBridgeReady && isStudioOrigin(webView.url)) {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('studio-native-image', { detail: $jsonStr }))",
                null,
            )
            return
        }
        if (pendingNativePayloads.size >= MAX_PENDING_PAYLOADS) {
            pendingNativePayloads.removeFirst()
        }
        pendingNativePayloads.addLast(jsonStr)
    }

    private fun flushPendingNativePayloads() {
        if (!webBridgeReady || !isStudioOrigin(webView.url)) return
        while (pendingNativePayloads.isNotEmpty()) {
            val jsonStr = pendingNativePayloads.removeFirst()
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('studio-native-image', { detail: $jsonStr }))",
                null,
            )
        }
    }

    private fun readFdBytesCapped(pfd: ParcelFileDescriptor, maxBytes: Int): ByteArray? {
        ParcelFileDescriptor.AutoCloseInputStream(pfd).use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > maxBytes) return null
                out.write(buf, 0, n)
            }
            return if (total > 0) out.toByteArray() else null
        }
    }

    private fun isSafeRelativePath(path: String?): Boolean =
        DoorSceneJson.sanitizeKStudioPath(path) != null

    private fun resolveTarget(intent: Intent?): String {
        val safePath = DoorSceneJson.sanitizeKStudioPath(intent?.getStringExtra(EXTRA_URL)) ?: return BuildConfig.STUDIO_URL
        return BuildConfig.STUDIO_URL.trimEnd('/') + safePath
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun initFcm() {
        if (!BuildConfig.HAS_FIREBASE) return
        try {
            FirebaseApp.initializeApp(this)
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_TOKEN, token).apply()
                pushCachedToken()
            }
        } catch (_: Exception) {
            // Firebase misconfigured: the app still works as a plain WebView.
        }
    }

    fun pushCachedToken() {
        val token = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_TOKEN, "").orEmpty()
        if (token.isEmpty()) return
        webView.post {
            if (!isStudioOrigin(webView.url)) return@post
            webView.evaluateJavascript(
                "window.__onFcmToken && window.__onFcmToken(${JSONObject.quote(token)})",
                null,
            )
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_FILE) {
            val result: Array<Uri>? = if (resultCode == Activity.RESULT_OK && data != null) {
                val clip = data.clipData
                if (clip != null && clip.itemCount > 0) {
                    Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                } else {
                    WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                }
            } else null
            fileCallback?.onReceiveValue(result)
            fileCallback = null
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onDestroy() {
        ioExecutor.shutdownNow()
        StudioMessagingService.onTokenRefreshed = null
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val PREFS = "kstudio"
        const val KEY_TOKEN = "fcm_token"
        const val EXTRA_URL = "url"
        private const val REQ_FILE = 1001
        private const val MAX_NATIVE_IMAGE_BYTES = 10 * 1024 * 1024
        private const val MAX_PENDING_PAYLOADS = 10
        private val IMAGE_MIME_TYPES = arrayOf("image/*")
    }
}
