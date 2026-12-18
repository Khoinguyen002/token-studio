package vn.id.dounus.kstudio

import android.app.NotificationManager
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
        if (
            action != ACTION_SCENE &&
            action != ACTION_REFRESH &&
            action != ACTION_CANCEL_CONFIRM &&
            action != ACTION_CANCEL_PIPELINE &&
            action != ACTION_NOTIF_ACTION
        ) {
            return
        }
        val expectedNonce = DoorWidgetStore.getOrCreateNonce(context)
        if (intent.getStringExtra(EXTRA_NONCE) != expectedNonce) {
            return
        }

        val appCtx = context.applicationContext
        when (action) {
            ACTION_CANCEL_CONFIRM -> {
                cancelConfirmTimeout()
                DoorWidgetStore.clearPendingConfirm(appCtx)
                renderAll(appCtx)
            }
            ACTION_CANCEL_PIPELINE -> {
                cancelConfirmTimeout()
                DoorWidgetStore.clearPendingConfirm(appCtx)
                ScenePipelineService.cancelRunning(appCtx)
            }
            ACTION_REFRESH -> {
                cancelConfirmTimeout()
                DoorWidgetStore.clearPendingConfirm(appCtx)
                DoorWidgetStore.setBusy(appCtx, "Đang đồng bộ...")
                renderAll(appCtx)
                val pendingResult = safeGoAsync()
                ioExecutor.execute {
                    try {
                        applyFetchAndRender(appCtx)
                    } finally {
                        pendingResult?.finish()
                    }
                }
            }
            ACTION_SCENE -> {
                val sceneId = intent.getStringExtra(EXTRA_SCENE_ID) ?: return
                handleSceneTrigger(appCtx, sceneId)
            }
            ACTION_NOTIF_ACTION -> {
                val dismissId = intent.getIntExtra(EXTRA_DISMISS_NOTIF_ID, 0)
                if (dismissId > 0) {
                    val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.cancel(dismissId)
                }
                val targetJson = intent.getStringExtra(EXTRA_NOTIF_TARGET)
                val target = DoorSceneJson.parseTargetString(targetJson) ?: return
                handleNotifTarget(appCtx, target)
            }
        }
    }

    private fun safeGoAsync(): PendingResult? =
        try {
            goAsync()
        } catch (_: Throwable) {
            null
        }

    private fun handleSceneTrigger(context: Context, sceneId: String) {
        val scene = DoorSceneStore.findScene(context, sceneId)
        if (scene == null || scene.steps.isEmpty()) {
            DoorWidgetStore.clearPendingConfirm(context)
            renderAll(context)
            return
        }

        val state = DoorWidgetStore.load(context)
        if (scene.hasDoorStep() && (state.authRequired || state.blocked)) {
            DoorWidgetStore.clearPendingConfirm(context)
            renderAll(context)
            return
        }

        if (scene.confirm2Tap) {
            val actionKey = "scene:${scene.id}"
            val existing = DoorWidgetStore.getPendingConfirm(context)
            if (existing == null || existing.actionKey != actionKey) {
                DoorWidgetStore.setPendingConfirm(context, actionKey, scene.name, CONFIRM_WINDOW_MS)
                scheduleConfirmTimeout(context)
                renderAll(context)
                return
            }
            cancelConfirmTimeout()
            DoorWidgetStore.clearPendingConfirm(context)
        }

        runSceneFromBackground(context, scene)
    }

    private fun handleNotifTarget(context: Context, target: NotifyTarget) {
        cancelConfirmTimeout()
        DoorWidgetStore.clearPendingConfirm(context)

        when (target) {
            NotifyTarget.Dismiss -> renderAll(context)
            is NotifyTarget.DoorCommand -> {
                ScenePipelineService.cancelRunning(context)
                executeSingleDoorAsync(
                    context = context,
                    doorAction = target.action,
                    percent = target.percent,
                    durationSec = target.durationSec,
                )
            }
            is NotifyTarget.RunScene -> {
                val targetScene = DoorSceneStore.findScene(context, target.sceneId)
                if (targetScene == null) {
                    renderAll(context)
                    return
                }
                runSceneFromBackground(context, targetScene)
            }
            is NotifyTarget.OpenApp, is NotifyTarget.OpenKStudio -> {
                // OpenApp / OpenKStudio targets use Activity PendingIntents directly; ignore fallback safely.
            }
        }
    }

    private fun runSceneFromBackground(context: Context, scene: DoorScene) {
        ScenePipelineService.cancelRunning(context)
        if (scene.isSingleDoorStep()) {
            val step = scene.steps[0] as SceneStep.DoorCommand
            executeSingleDoorAsync(
                context = context,
                doorAction = step.action,
                percent = step.percent,
                durationSec = step.durationSec,
            )
            return
        }
        ScenePipelineService.startScene(context, scene.id, skipImmediateLaunch = false)
    }

    private fun executeSingleDoorAsync(
        context: Context,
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
                var deviceId = DoorWidgetStore.load(context).deviceId
                if (deviceId.isBlank()) {
                    when (val statusRes = DoorWidgetApi.fetchStatus(context)) {
                        is DoorApiResult.Success -> {
                            DoorWidgetStore.save(
                                context,
                                statusRes.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                            )
                            deviceId = statusRes.data.deviceId
                        }
                        is DoorApiResult.AuthRequired -> {
                            val current = DoorWidgetStore.load(context)
                            DoorWidgetStore.save(
                                context,
                                current.copy(authRequired = true, busyMessage = null, errorMessage = null),
                            )
                            renderAll(context)
                            return@execute
                        }
                        is DoorApiResult.Failure -> {
                            DoorWidgetStore.setError(context, statusRes.message)
                            renderAll(context)
                            return@execute
                        }
                    }
                }

                if (deviceId.isBlank()) {
                    DoorWidgetStore.setError(context, "Chưa cấu hình cửa")
                    renderAll(context)
                    return@execute
                }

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

    companion object {
        private const val ACTION_SCENE = "vn.id.dounus.kstudio.widget.ACTION_SCENE"
        private const val ACTION_REFRESH = "vn.id.dounus.kstudio.widget.ACTION_REFRESH"
        private const val ACTION_CANCEL_CONFIRM = "vn.id.dounus.kstudio.widget.ACTION_CANCEL_CONFIRM"
        const val ACTION_CANCEL_PIPELINE = "vn.id.dounus.kstudio.widget.ACTION_CANCEL_PIPELINE"
        const val ACTION_NOTIF_ACTION = "vn.id.dounus.kstudio.widget.ACTION_NOTIF_ACTION"

        private const val EXTRA_SCENE_ID = "scene_id"
        private const val EXTRA_NONCE = "nonce"
        const val EXTRA_NOTIF_TARGET = "notif_target"
        const val EXTRA_DISMISS_NOTIF_ID = "dismiss_notif_id"

        private const val CONFIRM_WINDOW_MS = 5_000L
        private const val CONFIRM_EXPIRE_CHECK_MS = 5_150L
        private const val POST_COMMAND_POLL_DELAY_MS = 2_200L
        private const val EXPANDED_MIN_HEIGHT_DP = 105

        private val COMPACT_SLOT_IDS = intArrayOf(
            R.id.slot_0,
            R.id.slot_1,
            R.id.slot_2,
            R.id.slot_3,
        )
        private val COMPACT_SLOT_ICON_IDS = intArrayOf(
            R.id.slot_0_icon,
            R.id.slot_1_icon,
            R.id.slot_2_icon,
            R.id.slot_3_icon,
        )
        private val COMPACT_SLOT_LABEL_IDS = intArrayOf(
            R.id.slot_0_label,
            R.id.slot_1_label,
            R.id.slot_2_label,
            R.id.slot_3_label,
        )
        private val EXPANDED_SLOT_IDS = intArrayOf(
            R.id.slot_0,
            R.id.slot_1,
            R.id.slot_2,
            R.id.slot_3,
            R.id.slot_4,
            R.id.slot_5,
            R.id.slot_6,
            R.id.slot_7,
        )
        private val EXPANDED_SLOT_ICON_IDS = intArrayOf(
            R.id.slot_0_icon,
            R.id.slot_1_icon,
            R.id.slot_2_icon,
            R.id.slot_3_icon,
            R.id.slot_4_icon,
            R.id.slot_5_icon,
            R.id.slot_6_icon,
            R.id.slot_7_icon,
        )
        private val EXPANDED_SLOT_LABEL_IDS = intArrayOf(
            R.id.slot_0_label,
            R.id.slot_1_label,
            R.id.slot_2_label,
            R.id.slot_3_label,
            R.id.slot_4_label,
            R.id.slot_5_label,
            R.id.slot_6_label,
            R.id.slot_7_label,
        )

        private val COLOR_TEXT_PRIMARY = Color.parseColor("#f4f4f6")
        private val COLOR_TEXT_MUTED = Color.parseColor("#a1a1aa")
        private val COLOR_TEXT_AMBER = Color.parseColor("#fbbf24")
        private val COLOR_TEXT_ROSE = Color.parseColor("#fda4af")
        private val COLOR_TEXT_DARK = Color.parseColor("#09090b")
        private val COLOR_TEXT_WHITE = Color.parseColor("#ffffff")

        // Solid buttons (same pill style as base Button): icon + label contrast on opaque fill.
        private val COLOR_ICON_ACCENT = Color.parseColor("#09090b")
        private val COLOR_ICON_EMERALD = Color.parseColor("#09090b")
        private val COLOR_ICON_AMBER = Color.parseColor("#09090b")
        private val COLOR_ICON_ROSE = Color.parseColor("#ffffff")
        private val COLOR_ICON_NEUTRAL = Color.parseColor("#e4e4e7")

        // Solid badge pill foregrounds, per AGENTS.md §8 badging rule.
        private val PILL_TEXT_LIGHT = Color.parseColor("#09090b")
        private val PILL_TEXT_DARK = Color.parseColor("#ffffff")
        private val PILL_TEXT_NEUTRAL = Color.parseColor("#f4f4f6")

        private val ioExecutor = Executors.newSingleThreadExecutor()
        private val mainHandler = Handler(Looper.getMainLooper())
        private var confirmTimeoutRunnable: Runnable? = null

        fun hasWidgets(context: Context): Boolean {
            val mgr = AppWidgetManager.getInstance(context)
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

        fun cancelPipelinePendingIntent(context: Context, requestCode: Int): PendingIntent {
            val nonce = DoorWidgetStore.getOrCreateNonce(context)
            val intent = Intent(context, DoorWidgetProvider::class.java).apply {
                action = ACTION_CANCEL_PIPELINE
                putExtra(EXTRA_NONCE, nonce)
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        fun notifActionPendingIntent(
            context: Context,
            targetJson: String,
            dismissNotifId: Int,
            nonce: String,
            requestCode: Int,
        ): PendingIntent {
            val intent = Intent(context, DoorWidgetProvider::class.java).apply {
                action = ACTION_NOTIF_ACTION
                putExtra(EXTRA_NONCE, nonce)
                putExtra(EXTRA_NOTIF_TARGET, targetJson)
                putExtra(EXTRA_DISMISS_NOTIF_ID, dismissNotifId)
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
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

        fun scheduleConfirmTimeout(context: Context) {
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
            val sceneConfig = DoorSceneStore.load(context)
            val widgetScenes = sceneConfig.scenes.filter { it.showOnWidget }
            val needsDoorAuth = widgetScenes.any { it.hasDoorStep() }
            val doorBlockedOrUnset = needsDoorAuth && (state.authRequired || !state.configured || state.deviceId.isBlank() || state.blocked)
            val showCta = widgetScenes.isEmpty() || doorBlockedOrUnset

            val cardBgRes = when (sceneConfig.widgetBg) {
                "dark" -> R.drawable.widget_bg
                "glass" -> R.drawable.widget_bg_glass
                else -> R.drawable.widget_bg_transparent
            }
            views.setInt(R.id.widget_card, "setBackgroundResource", cardBgRes)

            val runningScene = ScenePipelineService.runningSceneName
            val runningDetail = ScenePipelineService.runningDetail
            val (statusLabel, statusPillBg, statusTextColor) = computeStatusUi(state)

            if (!expanded && confirm != null) {
                val secLeft = ((confirm.expiresAt - System.currentTimeMillis() + 999L) / 1000L).coerceIn(1L, 5L)
                views.setTextViewText(R.id.widget_title, "Chạm lại ${confirm.label}")
                views.setTextColor(R.id.widget_title, COLOR_TEXT_AMBER)
                views.setTextViewText(R.id.widget_status, "Xác nhận · ${secLeft}s")
                applyStatusPill(views, R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
            } else if (!expanded && state.errorMessage != null) {
                views.setTextViewText(R.id.widget_title, state.errorMessage)
                views.setTextColor(R.id.widget_title, COLOR_TEXT_ROSE)
                views.setTextViewText(R.id.widget_status, "Lỗi")
                applyStatusPill(views, R.drawable.widget_pill_rose, PILL_TEXT_DARK)
            } else {
                views.setTextViewText(R.id.widget_title, state.deviceName.ifBlank { "Cửa cuốn" })
                views.setTextColor(R.id.widget_title, COLOR_TEXT_PRIMARY)
                if (runningScene != null) {
                    views.setTextViewText(R.id.widget_status, "$runningScene · Hủy")
                    applyStatusPill(views, R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
                } else if (state.busyMessage != null) {
                    views.setTextViewText(R.id.widget_status, state.busyMessage)
                    applyStatusPill(views, R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
                } else {
                    views.setTextViewText(R.id.widget_status, statusLabel)
                    applyStatusPill(views, statusPillBg, statusTextColor)
                }
            }

            views.setOnClickPendingIntent(
                R.id.widget_header,
                openSmartHomePendingIntent(context, reqCode(widgetId, 1)),
            )
            if (runningScene != null) {
                views.setOnClickPendingIntent(
                    R.id.widget_status_pill,
                    cancelPipelinePendingIntent(context, reqCode(widgetId, 4)),
                )
            } else {
                views.setOnClickPendingIntent(
                    R.id.widget_status_pill,
                    openSmartHomePendingIntent(context, reqCode(widgetId, 4)),
                )
            }
            views.setOnClickPendingIntent(
                R.id.widget_refresh,
                refreshPendingIntent(context, nonce, reqCode(widgetId, 2)),
            )
            views.setOnClickPendingIntent(
                R.id.widget_settings,
                openSmartHomePendingIntent(context, reqCode(widgetId, 6), "/smart-home?section=widget"),
            )

            if (expanded) {
                bindExpandedMeta(views, state, confirm, runningScene, runningDetail)
            }

            if (showCta) {
                views.setViewVisibility(R.id.widget_controls_row, View.GONE)
                if (expanded) {
                    views.setViewVisibility(R.id.widget_secondary_row, View.GONE)
                }
                views.setViewVisibility(R.id.widget_cta_btn, View.VISIBLE)
                val ctaText = when {
                    widgetScenes.isEmpty() -> "Chưa ghim ngữ cảnh · Mở K Studio"
                    state.authRequired -> "Đăng nhập lại K Studio"
                    state.blocked -> "Đã khóa quyền · Mở K Studio"
                    else -> "Mở K Studio để cấu hình"
                }
                views.setTextViewText(R.id.widget_cta_btn, ctaText)
                views.setOnClickPendingIntent(
                    R.id.widget_cta_btn,
                    openSmartHomePendingIntent(
                        context,
                        reqCode(widgetId, 3),
                        if (widgetScenes.isEmpty()) "/smart-home?section=widget" else "/smart-home",
                    ),
                )
            } else {
                views.setViewVisibility(R.id.widget_cta_btn, View.GONE)
                views.setViewVisibility(R.id.widget_controls_row, View.VISIBLE)

                val slotIds = if (expanded) EXPANDED_SLOT_IDS else COMPACT_SLOT_IDS
                val iconIds = if (expanded) EXPANDED_SLOT_ICON_IDS else COMPACT_SLOT_ICON_IDS
                val labelIds = if (expanded) EXPANDED_SLOT_LABEL_IDS else COMPACT_SLOT_LABEL_IDS
                val visibleLimit = slotIds.size.coerceAtMost(widgetScenes.size)

                for (i in slotIds.indices) {
                    val viewId = slotIds[i]
                    if (i < visibleLimit) {
                        val scene = widgetScenes[i]
                        views.setViewVisibility(viewId, View.VISIBLE)
                        val armed = confirm?.actionKey == "scene:${scene.id}"
                        val (bgRes, iconTint, labelColor) = resolveSceneButtonStyle(scene.color)
                        val iconRes = resolveSceneIconRes(scene.resolvedIconKey())
                        val pi = scenePendingIntent(
                            context = context,
                            scene = scene,
                            isArmed = armed,
                            nonce = nonce,
                            requestCode = reqCode(widgetId, 10 + i),
                        )
                        bindButton(
                            views = views,
                            containerId = viewId,
                            iconId = iconIds[i],
                            labelId = labelIds[i],
                            iconRes = iconRes,
                            iconTint = iconTint,
                            labelColor = labelColor,
                            labelText = scene.name,
                            normalBg = bgRes,
                            armed = armed,
                            pi = pi,
                        )
                    } else {
                        views.setViewVisibility(viewId, View.GONE)
                    }
                }

                if (expanded) {
                    views.setViewVisibility(R.id.widget_secondary_row, View.VISIBLE)
                    if (widgetScenes.size <= 4) {
                        views.setViewVisibility(R.id.btn_open_app, View.VISIBLE)
                        views.setOnClickPendingIntent(
                            R.id.btn_open_app,
                            openSmartHomePendingIntent(context, reqCode(widgetId, 5), "/smart-home?section=widget"),
                        )
                    } else {
                        views.setViewVisibility(R.id.btn_open_app, View.GONE)
                    }
                }
            }

            manager.updateAppWidget(widgetId, views)
        }

        private fun scenePendingIntent(
            context: Context,
            scene: DoorScene,
            isArmed: Boolean,
            nonce: String,
            requestCode: Int,
        ): PendingIntent {
            val shouldLaunchViaActivity = (!scene.confirm2Tap || isArmed) && scene.immediateLaunch() != null
            if (shouldLaunchViaActivity) {
                val intent = Intent(context, SceneActionActivity::class.java).apply {
                    putExtra(SceneActionActivity.EXTRA_SCENE_ID, scene.id)
                    putExtra(SceneActionActivity.EXTRA_FROM_WIDGET, true)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                return PendingIntent.getActivity(
                    context,
                    requestCode,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
            val intent = Intent(context, DoorWidgetProvider::class.java).apply {
                action = ACTION_SCENE
                putExtra(EXTRA_NONCE, nonce)
                putExtra(EXTRA_SCENE_ID, scene.id)
            }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun resolveSceneButtonStyle(color: String): Triple<Int, Int, Int> =
            when (color) {
                "primary" -> Triple(R.drawable.widget_btn_primary, COLOR_ICON_ACCENT, COLOR_TEXT_DARK)
                "stop" -> Triple(R.drawable.widget_btn_stop, COLOR_ICON_ROSE, COLOR_TEXT_WHITE)
                "emerald" -> Triple(R.drawable.widget_btn_emerald, COLOR_ICON_EMERALD, COLOR_TEXT_DARK)
                "amber" -> Triple(R.drawable.widget_btn_amber, COLOR_ICON_AMBER, COLOR_TEXT_DARK)
                else -> Triple(R.drawable.widget_btn_neutral, COLOR_ICON_NEUTRAL, COLOR_TEXT_PRIMARY)
            }

        private fun resolveSceneIconRes(iconKey: String): Int =
            when (iconKey) {
                "open" -> R.drawable.ic_scene_open
                "close" -> R.drawable.ic_scene_close
                "stop" -> R.drawable.ic_scene_stop
                "percent" -> R.drawable.ic_scene_percent
                "timer" -> R.drawable.ic_scene_timer
                "lock" -> R.drawable.ic_scene_lock
                "unlock" -> R.drawable.ic_scene_unlock
                "camera" -> R.drawable.ic_scene_camera
                "app" -> R.drawable.ic_scene_app
                "bell" -> R.drawable.ic_scene_bell
                else -> R.drawable.ic_scene_bolt
            }

        private fun bindExpandedMeta(
            views: RemoteViews,
            state: DoorWidgetData,
            confirm: PendingConfirm?,
            runningScene: String?,
            runningDetail: String?,
        ) {
            if (confirm != null) {
                val secLeft = ((confirm.expiresAt - System.currentTimeMillis() + 999L) / 1000L).coerceIn(1L, 5L)
                views.setTextViewText(R.id.widget_meta, "Chạm lại ${confirm.label} để xác nhận (${secLeft}s)")
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_AMBER)
            } else if (runningScene != null) {
                val detail = runningDetail?.takeIf { it.isNotBlank() } ?: "Đang chạy..."
                views.setTextViewText(R.id.widget_meta, "$runningScene · $detail (chạm badge để hủy)")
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
                views.setTextViewText(R.id.widget_meta, "Chạm tiêu đề để tùy chỉnh ngữ cảnh")
                views.setTextColor(R.id.widget_meta, COLOR_TEXT_MUTED)
            }

            if (state.locked == null) {
                views.setViewVisibility(R.id.widget_lock_badge, View.GONE)
            } else {
                views.setViewVisibility(R.id.widget_lock_badge, View.VISIBLE)
                if (state.locked) {
                    views.setTextViewText(R.id.widget_lock_badge, "Đã khóa")
                    views.setInt(R.id.widget_lock_badge, "setBackgroundResource", R.drawable.widget_pill_rose)
                    views.setTextColor(R.id.widget_lock_badge, PILL_TEXT_DARK)
                } else {
                    views.setTextViewText(R.id.widget_lock_badge, "Mở khóa")
                    views.setInt(R.id.widget_lock_badge, "setBackgroundResource", R.drawable.widget_pill_emerald)
                    views.setTextColor(R.id.widget_lock_badge, PILL_TEXT_LIGHT)
                }
            }
        }

        private fun bindButton(
            views: RemoteViews,
            containerId: Int,
            iconId: Int,
            labelId: Int,
            iconRes: Int,
            iconTint: Int,
            labelColor: Int,
            labelText: String,
            normalBg: Int,
            armed: Boolean,
            pi: PendingIntent,
        ) {
            if (armed) {
                views.setInt(containerId, "setBackgroundResource", R.drawable.widget_btn_armed)
                views.setImageViewResource(iconId, R.drawable.ic_scene_check)
                views.setInt(iconId, "setColorFilter", COLOR_TEXT_DARK)
                views.setTextViewText(labelId, "Xác nhận")
                views.setTextColor(labelId, COLOR_TEXT_DARK)
            } else {
                views.setInt(containerId, "setBackgroundResource", normalBg)
                views.setImageViewResource(iconId, iconRes)
                views.setInt(iconId, "setColorFilter", iconTint)
                views.setTextViewText(labelId, labelText)
                views.setTextColor(labelId, labelColor)
            }
            views.setOnClickPendingIntent(containerId, pi)
        }

        private fun applyStatusPill(views: RemoteViews, pillBgRes: Int, textColor: Int) {
            views.setInt(R.id.widget_status_pill, "setBackgroundResource", pillBgRes)
            views.setTextColor(R.id.widget_status, textColor)
            val dotColor = Color.argb(204, Color.red(textColor), Color.green(textColor), Color.blue(textColor))
            views.setInt(R.id.widget_dot, "setColorFilter", dotColor)
        }

        private fun computeStatusUi(state: DoorWidgetData): Triple<String, Int, Int> {
            val posSuffix = state.position?.let { " $it%" } ?: ""
            return when {
                state.authRequired -> Triple("Cần đăng nhập", R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
                !state.configured -> Triple("Chưa liên kết", R.drawable.widget_pill_zinc, PILL_TEXT_NEUTRAL)
                !state.connected || !state.online -> Triple("Mất kết nối", R.drawable.widget_pill_rose, PILL_TEXT_DARK)
                state.blocked -> Triple("Đã khóa quyền", R.drawable.widget_pill_rose, PILL_TEXT_DARK)
                state.motion == "opening" -> Triple("Đang mở$posSuffix", R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
                state.motion == "closing" -> Triple("Đang đóng$posSuffix", R.drawable.widget_pill_coastal, PILL_TEXT_DARK)
                state.position == 0 -> Triple("Đóng 0%", R.drawable.widget_pill_emerald, PILL_TEXT_LIGHT)
                state.position == 100 -> Triple("Mở 100%", R.drawable.widget_pill_amber, PILL_TEXT_LIGHT)
                state.position != null -> Triple("Mở ${state.position}%", R.drawable.widget_pill_coastal, PILL_TEXT_DARK)
                else -> Triple("Sẵn sàng", R.drawable.widget_pill_emerald, PILL_TEXT_LIGHT)
            }
        }

        private fun formatTime(ts: Long): String =
            SimpleDateFormat("HH:mm", Locale("vi", "VN")).format(Date(ts))

        private fun reqCode(widgetId: Int, slot: Int): Int = (widgetId * 32) + slot

        private fun openSmartHomePendingIntent(
            context: Context,
            requestCode: Int,
            path: String = "/smart-home",
        ): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, path)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun refreshPendingIntent(context: Context, nonce: String, requestCode: Int): PendingIntent {
            val intent = Intent(context, DoorWidgetProvider::class.java).apply {
                action = ACTION_REFRESH
                putExtra(EXTRA_NONCE, nonce)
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
