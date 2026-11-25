package vn.id.dounus.kstudio

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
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
import androidx.annotation.RequiresApi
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
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var clipboardManager: ClipboardManager
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @Volatile
    private var currentUrl: String? = null

    @Volatile
    private var webBridgeReady = false

    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val lastSuggestedFingerprint = AtomicReference<String?>(null)
    private val pendingNativePayloads = ArrayDeque<String>()
    private var clipboardSeeded = false
    private var lastClipTimestamp = 0L
    private var screenCaptureToken: Any? = null

    private val clipListener = ClipboardManager.OnPrimaryClipChangedListener {
        if (hasWindowFocus()) {
            checkNativeClipboardImage(markOnly = false)
        }
    }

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

    /** JS bridge consumed by apps/web/src/lib/notifications.ts and useClipboardImageSuggest.ts. */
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
        fun requestClipboardImage(): Boolean {
            if (!isStudioOrigin(currentUrl)) return false
            val hasImg = hasImageMime(clipboardManager.primaryClipDescription)
            if (hasImg) {
                webView.post {
                    checkNativeClipboardImage(markOnly = false, forceDirect = true)
                }
            }
            return hasImg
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

        clipboardManager = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboardManager.addPrimaryClipChangedListener(clipListener)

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
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                currentUrl = url
            }

            override fun onPageFinished(view: WebView, url: String?) {
                currentUrl = url
                CookieManager.getInstance().flush()
                if (isStudioOrigin(url)) pushCachedToken()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (!request.isForMainFrame) return
                currentUrl = null
                webBridgeReady = false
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
        StudioMessagingService.onTokenRefreshed = { pushCachedToken() }
        requestNotificationPermission()
        initFcm()
        webView.loadUrl(resolveTarget(intent))
        handleShareIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                screenCaptureToken = ScreenCaptureApi34.register(this) {
                    onNativeScreenCaptured()
                }
            } catch (_: SecurityException) {
                // Ignore if permission was stripped by OEM policy.
            }
        }
    }

    override fun onStop() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            screenCaptureToken?.let { token ->
                try {
                    ScreenCaptureApi34.unregister(this, token)
                } catch (_: Exception) {
                    // Ignore
                }
            }
            screenCaptureToken = null
        }
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (isStudioOrigin(currentUrl)) pushCachedToken()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) return
        if (!clipboardSeeded) {
            clipboardSeeded = true
            checkNativeClipboardImage(markOnly = true)
        } else {
            webView.postDelayed({
                if (hasWindowFocus()) checkNativeClipboardImage(markOnly = false)
            }, 250L)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShareIntent(intent)
        val path = intent.getStringExtra(EXTRA_URL) ?: return
        if (!isSafeRelativePath(path)) return
        if (isStudioOrigin(currentUrl)) {
            webView.post {
                if (!isStudioOrigin(webView.url)) return@post
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('studio-open-url', { detail: ${JSONObject.quote(path)} }))",
                    null,
                )
            }
        } else {
            webView.loadUrl(resolveTarget(intent))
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
            dispatchNativeImageUris(
                uris = imageUris,
                suggest = false,
                capturedAt = System.currentTimeMillis(),
            )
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
            dispatchNativeImageUris(
                uris = uris,
                suggest = false,
                capturedAt = System.currentTimeMillis(),
            )
        }
    }

    private fun onNativeScreenCaptured() {
        webView.postDelayed({
            if (hasWindowFocus()) checkNativeClipboardImage(markOnly = false)
        }, 450L)
        webView.postDelayed({
            if (hasWindowFocus()) checkNativeClipboardImage(markOnly = false)
        }, 1200L)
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

    private fun checkNativeClipboardImage(markOnly: Boolean, forceDirect: Boolean = false) {
        val desc = try {
            clipboardManager.primaryClipDescription
        } catch (_: Exception) {
            null
        } ?: return
        if (!hasImageMime(desc)) return

        val ts = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) desc.timestamp else 0L
        if (!forceDirect) {
            if (markOnly) {
                if (ts > 0L) lastClipTimestamp = ts
                return
            }
            if (ts > 0L && ts == lastClipTimestamp) return
            if (ts > 0L && (System.currentTimeMillis() - ts) > CLIP_MAX_AGE_MS) {
                lastClipTimestamp = ts
                return
            }
            if (ts > 0L) lastClipTimestamp = ts
        } else if (ts > 0L) {
            lastClipTimestamp = ts
        }

        val clip = try {
            clipboardManager.primaryClip
        } catch (_: Exception) {
            null
        } ?: return
        for (i in 0 until clip.itemCount) {
            val uri = clip.getItemAt(i).uri ?: continue
            if (isImageUri(uri, desc)) {
                dispatchNativeImageUris(
                    uris = listOf(uri),
                    suggest = !forceDirect,
                    capturedAt = if (ts > 0L) ts else System.currentTimeMillis(),
                )
                return
            }
        }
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

    private fun dispatchNativeImageUris(uris: List<Uri>, suggest: Boolean, capturedAt: Long) {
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
                    val fp = computeImageFingerprint(bytes, item.mimeType)
                    if (suggest) {
                        if (lastSuggestedFingerprint.get() == fp) continue
                    }
                    lastSuggestedFingerprint.set(fp)

                    val jsonStr = JSONObject().apply {
                        put("name", item.name)
                        put("mimeType", item.mimeType)
                        put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        put("capturedAt", capturedAt)
                    }.toString()

                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            deliverNativeImagePayload(suggest, jsonStr)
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

    private fun deliverNativeImagePayload(suggest: Boolean, jsonStr: String) {
        val eventName = if (suggest) "studio-native-clipboard-image" else "studio-native-image"
        if (webBridgeReady && isStudioOrigin(webView.url)) {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('$eventName', { detail: $jsonStr }))",
                null,
            )
            return
        }
        if (!suggest) {
            if (pendingNativePayloads.size >= MAX_PENDING_PAYLOADS) {
                pendingNativePayloads.removeFirst()
            }
            pendingNativePayloads.addLast(jsonStr)
        }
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

    private fun computeImageFingerprint(bytes: ByteArray, mimeType: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        md.update("${bytes.size}:$mimeType:".toByteArray(Charsets.UTF_8))
        val headLen = minOf(bytes.size, 32 * 1024)
        md.update(bytes, 0, headLen)
        if (bytes.size > headLen) {
            val tailLen = minOf(bytes.size - headLen, 32 * 1024)
            md.update(bytes, bytes.size - tailLen, tailLen)
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun isSafeRelativePath(path: String?): Boolean =
        !path.isNullOrBlank() && path.startsWith("/") && !path.startsWith("//")

    private fun resolveTarget(intent: Intent?): String {
        val path = intent?.getStringExtra(EXTRA_URL)
        if (!isSafeRelativePath(path)) return BuildConfig.STUDIO_URL
        return BuildConfig.STUDIO_URL.trimEnd('/') + path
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
        clipboardManager.removePrimaryClipChangedListener(clipListener)
        ioExecutor.shutdownNow()
        StudioMessagingService.onTokenRefreshed = null
        webView.destroy()
        super.onDestroy()
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private object ScreenCaptureApi34 {
        fun register(activity: Activity, onCaptured: () -> Unit): Activity.ScreenCaptureCallback {
            val cb = Activity.ScreenCaptureCallback { onCaptured() }
            activity.registerScreenCaptureCallback(ContextCompat.getMainExecutor(activity), cb)
            return cb
        }

        fun unregister(activity: Activity, token: Any) {
            activity.unregisterScreenCaptureCallback(token as Activity.ScreenCaptureCallback)
        }
    }

    companion object {
        const val PREFS = "kstudio"
        const val KEY_TOKEN = "fcm_token"
        const val EXTRA_URL = "url"
        private const val REQ_FILE = 1001
        private const val CLIP_MAX_AGE_MS = 60_000L
        private const val MAX_NATIVE_IMAGE_BYTES = 10 * 1024 * 1024
        private const val MAX_PENDING_PAYLOADS = 10
        private val IMAGE_MIME_TYPES = arrayOf("image/*")
    }
}
