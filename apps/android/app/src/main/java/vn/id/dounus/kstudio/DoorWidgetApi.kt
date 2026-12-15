package vn.id.dounus.kstudio

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.nio.charset.StandardCharsets

sealed class DoorApiResult {
    data class Success(val data: DoorWidgetData) : DoorApiResult()
    data class AuthRequired(val message: String) : DoorApiResult()
    data class Failure(val message: String) : DoorApiResult()
}

object DoorWidgetApi {
    private const val CONNECT_TIMEOUT_MS = 4_500
    private const val READ_TIMEOUT_MS = 6_500

    fun fetchStatus(context: Context): DoorApiResult {
        val base = BuildConfig.STUDIO_URL.trimEnd('/')
        return request(context, "GET", "$base/api/hunonic/status", null)
    }

    fun sendCommand(
        context: Context,
        deviceId: String,
        action: String,
        percent: Int? = null,
        durationSec: Int? = null,
    ): DoorApiResult {
        val base = BuildConfig.STUDIO_URL.trimEnd('/')
        val encodedId = Uri.encode(deviceId)
        val payload = JSONObject().apply {
            put("action", action)
            if (percent != null) put("percent", percent)
            if (durationSec != null) put("durationSec", durationSec)
        }.toString()
        return request(context, "POST", "$base/api/hunonic/doors/$encodedId/command", payload)
    }

    private fun readStudioCookie(baseUrl: String): String =
        try {
            CookieManager.getInstance().getCookie(baseUrl).orEmpty()
        } catch (_: Throwable) {
            ""
        }

    private fun request(
        context: Context,
        method: String,
        urlString: String,
        jsonBody: String?,
    ): DoorApiResult {
        val cookie = readStudioCookie(BuildConfig.STUDIO_URL)
        var conn: HttpURLConnection? = null
        return try {
            val url = URL(urlString)
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                instanceFollowRedirects = false
                useCaches = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                setRequestProperty("Accept", "application/json")
                if (cookie.isNotBlank()) {
                    setRequestProperty("Cookie", cookie)
                }
                if (jsonBody != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
            }

            if (jsonBody != null) {
                OutputStreamWriter(conn.outputStream, StandardCharsets.UTF_8).use { writer ->
                    writer.write(jsonBody)
                    writer.flush()
                }
            }

            val code = conn.responseCode
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308 || code == 401 || code == 403) {
                return DoorApiResult.AuthRequired("Phiên đăng nhập đã hết hạn")
            }

            val contentType = conn.contentType.orEmpty()
            val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
            val bodyText = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty().trim()

            if (contentType.contains("text/html", ignoreCase = true) || bodyText.startsWith("<")) {
                return DoorApiResult.AuthRequired("Cần xác thực lại K Studio")
            }

            if (code !in 200..299) {
                val errMsg = try {
                    JSONObject(bodyText).optString("error").trim()
                } catch (_: Exception) {
                    ""
                }.ifEmpty { "Lỗi máy chủ ($code)" }
                return DoorApiResult.Failure(errMsg)
            }

            val parsed = DoorWidgetJson.parseSnapshotJson(bodyText)
                ?: return DoorApiResult.Failure("Dữ liệu phản hồi không hợp lệ")
            DoorApiResult.Success(parsed)
        } catch (_: SocketTimeoutException) {
            DoorApiResult.Failure("Hết thời gian kết nối")
        } catch (_: Exception) {
            if (readStudioCookie(context.let { BuildConfig.STUDIO_URL }).isBlank()) {
                DoorApiResult.AuthRequired("Cần đăng nhập K Studio")
            } else {
                DoorApiResult.Failure("Không kết nối được K Studio")
            }
        } finally {
            conn?.disconnect()
        }
    }
}
