package vn.id.dounus.kstudio

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

class DoorWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        if (appWidgetIds.isEmpty()) return
        renderAll(context, appWidgetManager, appWidgetIds)
        val pendingResult = safeGoAsync()
        ioExecutor.execute {
            try {
                applyFetchAndRender(context.applicationContext)
            } finally {
                pendingResult?.finish()
            }
        }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        renderWidget(context, appWidgetManager, appWidgetId, newOptions)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        if (!hasWidgets(context)) {
            DoorWidgetStore.clearPendingConfirm(context)
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        val action = intent.action ?: return
        if (action != ACTION_COMMAND && action != ACTION_REFRESH && action != ACTION_CANCEL_CONFIRM) {
            return
        }
        val expectedNonce = DoorWidgetStore.getOrCreateNonce(context)
        if (intent.getStringExtra(EXTRA_NONCE) != expectedNonce) {
            return
        }

        when (action) {
            ACTION_CANCEL_CONFIRM -> {
                cancelConfirmTimeout()
                DoorWidgetStore.clearPendingConfirm(context)
                renderAll(context)
            }
            ACTION_REFRESH -> {
                cancelConfirmTimeout()
                DoorWidgetStore.clearPendingConfirm(context)
                DoorWidgetStore.setBusy(context, "Đang đồng bộ...")
                renderAll(context)
                val pendingResult = safeGoAsync()
                ioExecutor.execute {
                    try {
                        applyFetchAndRender(context.applicationContext)
                    } finally {
                        pendingResult?.finish()
                    }
                }
            }
            ACTION_COMMAND -> {
                val doorAction = intent.getStringExtra(EXTRA_DOOR_ACTION) ?: return
                handleCommandAction(context.applicationContext, doorAction)
            }
        }
    }

    private fun safeGoAsync(): PendingResult? =
        try {
            goAsync()
        } catch (_: Throwable) {
            null
        }

    private fun handleCommandAction(context: Context, doorAction: String) {
        val state = DoorWidgetStore.load(context)
        if (state.authRequired || !state.configured || state.deviceId.isBlank() || state.blocked) {
            DoorWidgetStore.clearPendingConfirm(context)
            renderAll(context)
            return
        }

        if (doorAction == "stop") {
            cancelConfirmTimeout()
            DoorWidgetStore.clearPendingConfirm(context)
            executeCommandAsync(context, state.deviceId, "stop", null, null)
            return
        }

        val (actionKey, label, percent, durationSec) = when (doorAction) {
            "open" -> CommandSpec("open", "Mở", null, null)
            "close" -> CommandSpec("close", "Đóng", null, null)
            "percent" -> {
                val pct = state.presetPercent.coerceIn(1, 99)
                CommandSpec("percent:$pct", "$pct%", pct, null)
            }
            "open_timed" -> CommandSpec("open_timed:10", "Mở 10s", null, 10)
            else -> return
        }

        val existing = DoorWidgetStore.getPendingConfirm(context)
        if (existing == null || existing.actionKey != actionKey) {
            DoorWidgetStore.setPendingConfirm(context, actionKey, label, CONFIRM_WINDOW_MS)
            scheduleConfirmTimeout(context)
            renderAll(context)
            return
        }

        cancelConfirmTimeout()
        DoorWidgetStore.clearPendingConfirm(context)
        executeCommandAsync(context, state.deviceId, doorAction, percent, durationSec)
    }

    private fun executeCommandAsync(
        context: Context,
        deviceId: String,
        doorAction: String,
        percent: Int?,
        durationSec: Int?,
    ) {
        DoorWidgetStore.setBusy(context, "Đang gửi...")
        renderAll(context)
        val pendingResult = safeGoAsync()
        ioExecutor.execute {
            try {
                val started = SystemClock.elapsedRealtime()
                when (val res = DoorWidgetApi.sendCommand(context, deviceId, doorAction, percent, durationSec)) {
                    is DoorApiResult.AuthRequired -> {
                        val current = DoorWidgetStore.load(context)
                        DoorWidgetStore.save(
                            context,
                            current.copy(authRequired = true, busyMessage = null, errorMessage = null),
                        )
                        renderAll(context)
                    }
                    is DoorApiResult.Failure -> {
                        DoorWidgetStore.setError(context, res.message)
                        renderAll(context)
                    }
                    is DoorApiResult.Success -> {
                        DoorWidgetStore.save(
                            context,
                            res.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                        )
                        renderAll(context)

                        if (SystemClock.elapsedRealtime() - started < 4_500L) {
                            try {
                                Thread.sleep(POST_COMMAND_POLL_DELAY_MS)
                            } catch (_: InterruptedException) {
                                return@execute
                            }
                            when (val followUp = DoorWidgetApi.fetchStatus(context)) {
                                is DoorApiResult.Success -> {
                                    DoorWidgetStore.save(
                                        context,
                                        followUp.data.copy(
                                            authRequired = false,
                                            errorMessage = null,
                                            busyMessage = null,
                                        ),
                                    )
                                    renderAll(context)
                                }
                                is DoorApiResult.AuthRequired -> {
                                    val cur = DoorWidgetStore.load(context)
                                    DoorWidgetStore.save(
                                        context,
                                        cur.copy(authRequired = true, busyMessage = null, errorMessage = null),
                                    )
                                    renderAll(context)
                                }
                                is DoorApiResult.Failure -> {
                                    // Command already succeeded; keep snapshot without flashing transient poll error.
                                }
                            }
                        }
                    }
                }
            } finally {
                pendingResult?.finish()
            }
        }
    }

    private data class CommandSpec(
        val actionKey: String,
        val label: String,
        val percent: Int?,
        val durationSec: Int?,
    )

    companion object {
        private const val ACTION_COMMAND = "vn.id.dounus.kstudio.widget.ACTION_COMMAND"
        private const val ACTION_REFRESH = "vn.id.dounus.kstudio.widget.ACTION_REFRESH"
        private const val ACTION_CANCEL_CONFIRM = "vn.id.dounus.kstudio.widget.ACTION_CANCEL_CONFIRM"
        private const val EXTRA_DOOR_ACTION = "door_action"
        private const val EXTRA_NONCE = "nonce"

        private const val CONFIRM_WINDOW_MS = 5_000L
        private const val CONFIRM_EXPIRE_CHECK_MS = 5_150L
        private const val POST_COMMAND_POLL_DELAY_MS = 2_200L
        private const val EXPANDED_MIN_HEIGHT_DP = 105

        private val COLOR_TEXT_PRIMARY = Color.parseColor("#f4f4f6")
        private val COLOR_TEXT_MUTED = Color.parseColor("#a1a1aa")
        private val COLOR_TEXT_ACCENT = Color.parseColor("#cabca5")
        private val COLOR_TEXT_NEUTRAL = Color.parseColor("#e4e4e7")
        private val COLOR_TEXT_NEUTRAL_DIM = Color.parseColor("#d4d4d8")
        private val COLOR_TEXT_EMERALD = Color.parseColor("#86efac")
        private val COLOR_TEXT_AMBER = Color.parseColor("#fbbf24")
        private val COLOR_TEXT_ROSE = Color.parseColor("#fda4af")
        private val COLOR_TEXT_DARK = Color.parseColor("#09090b")

        private val ioExecutor = Executors.newSingleThreadExecutor()
        private val mainHandler = Handler(Looper.getMainLooper())
        private var confirmTimeoutRunnable: Runnable? = null

        fun hasWidgets(context: Context): Boolean {
            val mgr = AppWidgetManager.getInstance(context) ?: return false
            val ids = mgr.getAppWidgetIds(ComponentName(context, DoorWidgetProvider::class.java))
            return ids.isNotEmpty()
        }

        fun renderAll(
            context: Context,
            manager: AppWidgetManager = AppWidgetManager.getInstance(context),
            widgetIds: IntArray = manager.getAppWidgetIds(ComponentName(context, DoorWidgetProvider::class.java)),
        ) {
            if (widgetIds.isEmpty()) return
            for (id in widgetIds) {
                val options = manager.getAppWidgetOptions(id)
                renderWidget(context, manager, id, options)
            }
        }

        fun refreshAllAsync(context: Context) {
            val appCtx = context.applicationContext
            if (!hasWidgets(appCtx)) return
            ioExecutor.execute {
                applyFetchAndRender(appCtx)
            }
        }

        fun updateFromSnapshotJson(context: Context, snapshotJson: String) {
            val appCtx = context.applicationContext
            if (!hasWidgets(appCtx)) return
            val parsed = DoorWidgetJson.parseSnapshotJson(snapshotJson) ?: return
            DoorWidgetStore.save(
                appCtx,
                parsed.copy(authRequired = false, errorMessage = null, busyMessage = null),
            )
            renderAll(appCtx)
        }

        private fun applyFetchAndRender(context: Context) {
            if (!hasWidgets(context)) return
            when (val res = DoorWidgetApi.fetchStatus(context)) {
                is DoorApiResult.Success -> {
                    DoorWidgetStore.save(
                        context,
                        res.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                    )
                }
                is DoorApiResult.AuthRequired -> {
                    val current = DoorWidgetStore.load(context)
                    DoorWidgetStore.save(
                        context,
                        current.copy(authRequired = true, busyMessage = null, errorMessage = null),
                    )
                }
                is DoorApiResult.Failure -> {
                    DoorWidgetStore.setError(context, res.message)
                }
            }
            renderAll(context)
        }

        private fun scheduleConfirmTimeout(context: Context) {
            val appCtx = context.applicationContext
            mainHandler.post {
                confirmTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                val r = Runnable {
                    if (DoorWidgetStore.getPendingConfirm(appCtx) == null) {
                        renderAll(appCtx)
                    }
                }
                confirmTimeoutRunnable = r
                mainHandler.postDelayed(r, CONFIRM_EXPIRE_CHECK_MS)
            }
        }

        private fun cancelConfirmTimeout() {
            mainHandler.post {
                confirmTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                confirmTimeoutRunnable = null
            }
        }

        private fun renderWidget(
            context: Context,
            manager: AppWidgetManager,
            widgetId: Int,
            options: Bundle?,
        ) {
            val minHeight = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0) ?: 0
            val expanded = minHeight >= EXPANDED_MIN_HEIGHT_DP
            val layoutId = if (expanded) R.layout.widget_door_expanded else R.layout.widget_door_compact
            val views = RemoteViews(context.packageName, layoutId)

            val state = DoorWidgetStore.load(context)
            val confirm = DoorWidgetStore.getPendingConfirm(context)
            val nonce = DoorWidgetStore.getOrCreateNonce(context)
            val showCta = state.authRequired || !state.configured || state.deviceId.isBlank() || state.blocked

            // Header title + dot + status pill
            val (statusLabel, statusColor, dotDrawable) = computeStatusUi(state)

            if (!expanded && confirm != null) {
                val secLeft = ((confirm.expiresAt - System.currentTimeMillis() + 999L) / 1000L).coerceIn(1L, 5L)
                views.setTextViewText(R.id.widget_title, "Chạm lại ${confirm.label}")
                views.setTextColor(R.id.widget_title, COLOR_TEXT_AMBER)
                views.setTextViewText(R.id.widget_status, "Xác nhận · ${secLeft}s")
                views.setTextColor(R.id.widget_status, COLOR_TEXT_AMBER)
                views.setImageViewResource(R.id.widget_dot, R.drawable.widget_dot_amber)
            } else if (!expanded && state.errorMessage != null) {
                views.setTextViewText(R.id.widget_title, state.errorMessage)
                views.setTextColor(R.id.widget_title, COLOR_TEXT_ROSE)
                views.setTextViewText(R.id.widget_status, "Lỗi")
                views.setTextColor(R.id.widget_status, COLOR_TEXT_ROSE)
                views.setImageViewResource(R.id.widget_dot, R.drawable.widget_dot_rose)
            } else {
                views.setTextViewText(R.id.widget_title, state.deviceName.ifBlank { "Cửa cuốn" })
                views.setTextColor(R.id.widget_title, COLOR_TEXT_PRIMARY)
                if (state.busyMessage != null) {
                    views.setTextViewText(R.id.widget_status, state.busyMessage)
                    views.setTextColor(R.id.widget_status, COLOR_TEXT_ACCENT)
                    views.setImageViewResource(R.id.widget_dot, R.drawable.widget_dot_amber)
                } else {
                    views.setTextViewText(R.id.widget_status, statusLabel)
                    views.setTextColor(R.id.widget_status, statusColor)
                    views.setImageViewResource(R.id.widget_dot, dotDrawable)
                }
            }

            // Header click -> open /smart-home in MainActivity; refresh button -> reload status
            views.setOnClickPendingIntent(
                R.id.widget_header,
                openSmartHomePendingIntent(context, reqCode(widgetId, 1)),
            )
            views.setOnClickPendingIntent(
                R.id.widget_refresh,
                broadcastPendingIntent(context, ACTION_REFRESH, null, nonce, reqCode(widgetId, 2)),
            )

            if (expanded) {
                bindExpandedMeta(views, state, confirm)
            }

            if (showCta) {
                views.setViewVisibility(R.id.widget_controls_row, View.GONE)
                if (expanded) {
                    views.setViewVisibility(R.id.widget_secondary_row, View.GONE)
                }
                views.setViewVisibility(R.id.widget_cta_btn, View.VISIBLE)
                val ctaText = when {
                    state.authRequired -> "Đăng nhập lại K Studio"
                    state.blocked -> "Đã khóa quyền · Mở K Studio"
                    else -> "Mở K Studio để cấu hình"
                }
                views.setTextViewText(R.id.widget_cta_btn, ctaText)
                views.setOnClickPendingIntent(
                    R.id.widget_cta_btn,
                    openSmartHomePendingIntent(context, reqCode(widgetId, 3)),
                )
            } else {
                views.setViewVisibility(R.id.widget_cta_btn, View.GONE)
                views.setViewVisibility(R.id.widget_controls_row, View.VISIBLE)

                val pct = state.presetPercent.coerceIn(1, 99)
                bindButton(
                    views = views,
                    viewId = R.id.btn_open,
                    normalText = "Mở",
                    normalBg = R.drawable.widget_btn_primary,
                    normalTextColor = COLOR_TEXT_ACCENT,
                    armed = confirm?.actionKey == "open",
                    pi = broadcastPendingIntent(context, ACTION_COMMAND, "open", nonce, reqCode(widgetId, 4)),
                )
                bindButton(
                    views = views,
                    viewId = R.id.btn_stop,
                    normalText = "Dừng",
                    normalBg = R.drawable.widget_btn_stop,
                    normalTextColor = COLOR_TEXT_ROSE,
                    armed = false,
                    pi = broadcastPendingIntent(context, ACTION_COMMAND, "stop", nonce, reqCode(widgetId, 5)),
                )
                bindButton(
                    views = views,
                    viewId = R.id.btn_percent,
                    normalText = "$pct%",
                    normalBg = R.drawable.widget_btn_neutral,
                    normalTextColor = COLOR_TEXT_NEUTRAL,
                    armed = confirm?.actionKey == "percent:$pct",
                    pi = broadcastPendingIntent(context, ACTION_COMMAND, "percent", nonce, reqCode(widgetId, 6)),
                )
                bindButton(
                    views = views,
                    viewId = R.id.btn_close,
                    normalText = "Đóng",
                    normalBg = R.drawable.widget_btn_neutral,
                    normalTextColor = COLOR_TEXT_NEUTRAL,
                    armed = confirm?.actionKey == "close",
                    pi = broadcastPendingIntent(context, ACTION_COMMAND, "close", nonce, reqCode(widgetId, 7)),
                )

                if (expanded) {
                    views.setViewVisibility(R.id.widget_secondary_row, View.VISIBLE)
                    bindButton(
                        views = views,
                        viewId = R.id.btn_timed,
                        normalText = "Mở 10s",
                        normalBg = R.drawable.widget_btn_neutral,
                        normalTextColor = COLOR_TEXT_NEUTRAL_DIM,
                        armed = confirm?.actionKey == "open_timed:10",
                        pi = broadcastPendingIntent(
                            context,
                            ACTION_COMMAND,
                            "open_timed",
                            nonce,
                            reqCode(widgetId, 8),
                        ),
                    )
                    views.setOnClickPendingIntent(
                        R.id.btn_open_app,
                        openSmartHomePendingIntent(context, reqCode(widgetId, 9)),
                    )
                }
            }

            manager.updateAppWidget(widgetId, views)
        }

        private fun bindExpandedMeta(
            views: RemoteViews,
            state: DoorWidgetData,
            confirm: PendingConfirm?,
        ) {
            if (confirm != null) {
                val secLeft = ((confirm.expiresAt - System.currentTimeMillis() + 999L) / 1000L).coerceIn(1L, 5L)
                views.setTextViewText(R.id.widget_meta, "Chạm lại ${confirm.label} để xác nhận (${secLeft}s)")
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_AMBER)
            } else if (state.errorMessage != null) {
                views.setTextViewText(R.id.widget_meta, state.errorMessage)
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_ROSE)
            } else if (state.lastEventSummary.isNotBlank()) {
                val timeStr = if (state.lastEventAt > 0L) formatTime(state.lastEventAt) else ""
                val text = if (timeStr.isNotEmpty()) "$timeStr · ${state.lastEventSummary}" else state.lastEventSummary
                views.setTextViewText(R.id.widget_meta, text)
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_MUTED)
            } else {
                views.setTextViewText(R.id.widget_meta, "Chạm tiêu đề để mở Smart Home")
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_MUTED)
            }

            if (state.locked == null) {
                views.setViewVisibility(R.id.widget_lock_badge, View.GONE)
            } else {
                views.setViewVisibility(R.id.widget_lock_badge, View.VISIBLE)
                if (state.locked) {
                    views.setTextViewText(R.id.widget_lock_badge, "Đã khóa")
                    views.setTextColor(R.id.widget_lock_badge, COLOR_TEXT_ROSE)
                } else {
                    views.setTextViewText(R.id.widget_lock_badge, "Mở khóa")
                    views.setTextColor(R.id.widget_lock_badge, COLOR_TEXT_EMERALD)
                }
            }
        }

        private fun bindButton(
            views: RemoteViews,
            viewId: Int,
            normalText: String,
            normalBg: Int,
            normalTextColor: Int,
            armed: Boolean,
            pi: PendingIntent,
        ) {
            if (armed) {
                views.setTextViewText(viewId, "Xác nhận")
                views.setInt(viewId, "setBackgroundResource", R.drawable.widget_btn_armed)
                views.setTextColor(viewId, COLOR_TEXT_DARK)
            } else {
                views.setTextViewText(viewId, normalText)
                views.setInt(viewId, "setBackgroundResource", normalBg)
                views.setTextColor(viewId, normalTextColor)
            }
            views.setOnClickPendingIntent(viewId, pi)
        }

        private fun computeStatusUi(state: DoorWidgetData): Triple<String, Int, Int> {
            val posSuffix = state.position?.let { " $it%" } ?: ""
            return when {
                state.authRequired -> Triple("Cần đăng nhập", COLOR_TEXT_AMBER, R.drawable.widget_dot_amber)
                !state.configured -> Triple("Chưa liên kết", COLOR_TEXT_MUTED, R.drawable.widget_dot_zinc)
                !state.connected || !state.online -> Triple("Mất kết nối", COLOR_TEXT_ROSE, R.drawable.widget_dot_zinc)
                state.blocked -> Triple("Đã khóa quyền", COLOR_TEXT_ROSE, R.drawable.widget_dot_rose)
                state.motion == "opening" -> Triple("Đang mở$posSuffix", COLOR_TEXT_AMBER, R.drawable.widget_dot_amber)
                state.motion == "closing" -> Triple("Đang đóng$posSuffix", COLOR_TEXT_ACCENT, R.drawable.widget_dot_amber)
                state.position == 0 -> Triple("Đóng 0%", COLOR_TEXT_EMERALD, R.drawable.widget_dot_emerald)
                state.position == 100 -> Triple("Mở 100%", COLOR_TEXT_AMBER, R.drawable.widget_dot_amber)
                state.position != null -> Triple("Mở ${state.position}%", COLOR_TEXT_ACCENT, R.drawable.widget_dot_amber)
                else -> Triple("Sẵn sàng", COLOR_TEXT_MUTED, R.drawable.widget_dot_emerald)
            }
        }

        private fun formatTime(ts: Long): String =
            SimpleDateFormat("HH:mm", Locale("vi", "VN")).format(Date(ts))

        private fun reqCode(widgetId: Int, slot: Int): Int = (widgetId * 16) + slot

        private fun openSmartHomePendingIntent(context: Context, requestCode: Int): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, "/smart-home")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun broadcastPendingIntent(
            context: Context,
            action: String,
            doorAction: String?,
            nonce: String,
            requestCode: Int,
        ): PendingIntent {
            val intent = Intent(context, DoorWidgetProvider::class.java).apply {
                this.action = action
                putExtra(EXTRA_NONCE, nonce)
                if (doorAction != null) {
                    putExtra(EXTRA_DOOR_ACTION, doorAction)
                }
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
