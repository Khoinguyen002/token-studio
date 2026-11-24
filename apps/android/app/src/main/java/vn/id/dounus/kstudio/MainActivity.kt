package vn.id.dounus.kstudio

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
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
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @Volatile
    private var currentUrl: String? = null

    private val studioHost: String = Uri.parse(BuildConfig.STUDIO_URL).host.orEmpty()

    private fun isStudioOrigin(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val u = Uri.parse(url)
        return u.scheme.equals("https", ignoreCase = true) &&
            u.host.equals(studioHost, ignoreCase = true)
    }

    /** JS bridge consumed by apps/web/src/lib/notifications.ts. */
    inner class Bridge {
        @JavascriptInterface
        fun getFcmToken(): String {
            if (!isStudioOrigin(currentUrl)) return ""
            return getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_TOKEN, "") ?: ""
        }

        @JavascriptInterface
        fun getDeviceLabel(): String = "${Build.MANUFACTURER} ${Build.MODEL} (app)"
    }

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
        webView = WebView(this)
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
    }

    override fun onResume() {
        super.onResume()
        if (isStudioOrigin(currentUrl)) pushCachedToken()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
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
        StudioMessagingService.onTokenRefreshed = null
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val PREFS = "kstudio"
        const val KEY_TOKEN = "fcm_token"
        const val EXTRA_URL = "url"
        private const val REQ_FILE = 1001
    }
}
