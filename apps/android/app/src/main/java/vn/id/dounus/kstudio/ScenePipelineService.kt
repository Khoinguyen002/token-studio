package vn.id.dounus.kstudio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class ScenePipelineService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)

        val sceneId = intent?.getStringExtra(EXTRA_SCENE_ID)?.trim().orEmpty()
        val skipImmediate = intent?.getBooleanExtra(EXTRA_SKIP_IMMEDIATE_APP, false) ?: false
        val scene = if (sceneId.isNotEmpty()) DoorSceneStore.findScene(applicationContext, sceneId) else null

        if (scene == null || scene.steps.isEmpty()) {
            startForegroundCompat(buildProgressNotification("K Studio", "Đang kết thúc..."))
            if (runSeq.get() == 0L || activeThread == null) {
                clearStateAndStop(this)
            }
            return START_NOT_STICKY
        }

        val myRunId = runSeq.incrementAndGet()
        activeThread?.interrupt()

        runningSceneName = scene.name
        runningDetail = "Đang chạy..."
        startForegroundCompat(buildProgressNotification(scene.name, "Đang chạy..."))
        DoorWidgetProvider.renderAll(applicationContext)

        val worker = Thread {
            try {
                executeScene(scene, skipImmediate, myRunId)
            } catch (_: InterruptedException) {
                // Cancelled or preempted by newer scene
            } finally {
                if (runSeq.get() == myRunId) {
                    activeThread = null
                    runningSceneName = null
                    runningDetail = null
                    DoorWidgetProvider.renderAll(applicationContext)
                    stopForegroundCompat()
                    stopSelf(startId)
                }
            }
        }
        worker.isDaemon = true
        activeThread = worker
        worker.start()

        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        runSeq.incrementAndGet()
        activeThread?.interrupt()
        activeThread = null
        runningSceneName = null
        runningDetail = null
        DoorWidgetProvider.renderAll(applicationContext)
        stopForegroundCompat()
        stopSelf(startId)
    }

    override fun onDestroy() {
        runSeq.incrementAndGet()
        activeThread?.interrupt()
        activeThread = null
        runningSceneName = null
        runningDetail = null
        DoorWidgetProvider.renderAll(applicationContext)
        super.onDestroy()
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                PROGRESS_NOTIF_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(PROGRESS_NOTIF_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
    }

    private fun isCancelled(myRunId: Long): Boolean =
        runSeq.get() != myRunId || Thread.currentThread().isInterrupted

    private fun updateProgress(sceneName: String, detail: String, myRunId: Long) {
        if (isCancelled(myRunId)) return
        runningDetail = detail
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(PROGRESS_NOTIF_ID, buildProgressNotification(sceneName, detail))
        DoorWidgetProvider.renderAll(applicationContext)
    }

    private fun buildProgressNotification(sceneName: String, detail: String): Notification {
        val openPi = PendingIntent.getActivity(
            this,
            9001,
            Intent(this, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, "/smart-home")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cancelPi = DoorWidgetProvider.cancelPipelinePendingIntent(this, 9002)
        return NotificationCompat.Builder(this, CHANNEL_PROGRESS)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle("Ngữ cảnh: $sceneName")
            .setContentText(detail)
            .setOngoing(true)
            .setSilent(true)
            .setColor(0xFFCABCA5.toInt())
            .setContentIntent(openPi)
            .addAction(0, "Hủy", cancelPi)
            .build()
    }

    private fun executeScene(scene: DoorScene, skipImmediateLaunch: Boolean, myRunId: Long) {
        var skippedImmediate = false
        var sawDelay = false

        for (index in scene.steps.indices) {
            if (isCancelled(myRunId)) return
            val step = scene.steps[index]
            when (step) {
                is SceneStep.DoorCommand -> {
                    updateProgress(scene.name, "Gửi lệnh ${describeDoorAction(step)}...", myRunId)
                    val ok = runDoorStep(step, myRunId)
                    if (!ok || isCancelled(myRunId)) return

                    val next = scene.steps.getOrNull(index + 1)
                    val hasMoreDoor = scene.steps.drop(index + 1).any { it is SceneStep.DoorCommand }
                    if (next !is SceneStep.Delay && !hasMoreDoor) {
                        Thread.sleep(2_000L)
                        if (!isCancelled(myRunId)) {
                            refreshStatusQuietly()
                        }
                    }
                }
                is SceneStep.Delay -> {
                    sawDelay = true
                    val prevStep = scene.steps.getOrNull(index - 1)
                    val total = step.seconds.coerceIn(1, 3600)
                    for (remaining in total downTo 1) {
                        if (isCancelled(myRunId)) return
                        if (remaining == total || remaining <= 5 || remaining % 5 == 0) {
                            updateProgress(scene.name, "Đang chờ ${remaining}s...", myRunId)
                        }
                        Thread.sleep(1_000L)
                        if (prevStep is SceneStep.DoorCommand && total - remaining + 1 == 2 && !isCancelled(myRunId)) {
                            refreshStatusQuietly()
                        }
                    }
                }
                is SceneStep.Notify -> {
                    updateProgress(scene.name, "Đang gửi thông báo...", myRunId)
                    postInteractivePrompt(step)
                }
                is SceneStep.OpenApp -> {
                    if (skipImmediateLaunch && !sawDelay && !skippedImmediate) {
                        skippedImmediate = true
                        continue
                    }
                    val label = step.appLabel.ifBlank { resolveAppLabel(step.packageName) }
                    updateProgress(scene.name, "Mở $label...", myRunId)
                    openAppOrNotify(step.packageName, label)
                }
                is SceneStep.OpenKStudio -> {
                    if (skipImmediateLaunch && !sawDelay && !skippedImmediate) {
                        skippedImmediate = true
                        continue
                    }
                    val label = step.label.ifBlank { describeKStudioPath(step.path) }
                    updateProgress(scene.name, "Mở $label...", myRunId)
                    openKStudioOrNotify(step.path, label)
                }
            }
        }
    }

    private fun runDoorStep(step: SceneStep.DoorCommand, myRunId: Long): Boolean {
        var deviceId = DoorWidgetStore.load(applicationContext).deviceId
        if (deviceId.isBlank()) {
            when (val statusRes = DoorWidgetApi.fetchStatus(applicationContext)) {
                is DoorApiResult.Success -> {
                    DoorWidgetStore.save(
                        applicationContext,
                        statusRes.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                    )
                    deviceId = statusRes.data.deviceId
                }
                is DoorApiResult.AuthRequired -> {
                    handleAuthRequired()
                    return false
                }
                is DoorApiResult.Failure -> {
                    DoorWidgetStore.setError(applicationContext, statusRes.message)
                    DoorWidgetProvider.renderAll(applicationContext)
                    return false
                }
            }
        }

        if (deviceId.isBlank() || isCancelled(myRunId)) return false

        return when (
            val res = DoorWidgetApi.sendCommand(
                context = applicationContext,
                deviceId = deviceId,
                action = step.action,
                percent = step.percent,
                durationSec = step.durationSec,
            )
        ) {
            is DoorApiResult.Success -> {
                DoorWidgetStore.save(
                    applicationContext,
                    res.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                )
                DoorWidgetProvider.renderAll(applicationContext)
                true
            }
            is DoorApiResult.AuthRequired -> {
                handleAuthRequired()
                false
            }
            is DoorApiResult.Failure -> {
                DoorWidgetStore.setError(applicationContext, res.message)
                DoorWidgetProvider.renderAll(applicationContext)
                false
            }
        }
    }

    private fun refreshStatusQuietly() {
        when (val res = DoorWidgetApi.fetchStatus(applicationContext)) {
            is DoorApiResult.Success -> {
                DoorWidgetStore.save(
                    applicationContext,
                    res.data.copy(authRequired = false, errorMessage = null, busyMessage = null),
                )
                DoorWidgetProvider.renderAll(applicationContext)
            }
            is DoorApiResult.AuthRequired -> handleAuthRequired()
            is DoorApiResult.Failure -> Unit
        }
    }

    private fun handleAuthRequired() {
        val cur = DoorWidgetStore.load(applicationContext)
        DoorWidgetStore.save(
            applicationContext,
            cur.copy(authRequired = true, busyMessage = null, errorMessage = null),
        )
        DoorWidgetProvider.renderAll(applicationContext)

        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val pi = PendingIntent.getActivity(
            this,
            9003,
            Intent(this, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, "/smart-home")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_PROMPTS)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle("K Studio cần đăng nhập lại")
            .setContentText("Phiên Cloudflare Access đã hết hạn, chạm để xác thực lại.")
            .setColor(0xFFF59E0B.toInt())
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        nm.notify(9004, notif)
    }

    private fun postInteractivePrompt(step: SceneStep.Notify) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val notifId = nextPromptNotifId()
        val nonce = DoorWidgetStore.getOrCreateNonce(applicationContext)

        val bodyIntent = PendingIntent.getActivity(
            this,
            notifId * 10,
            Intent(this, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, "/smart-home")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_PROMPTS)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(step.title.ifBlank { "K Studio · Cửa cuốn" })
            .setContentText(step.message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(step.message))
            .setColor(0xFFCABCA5.toInt())
            .setAutoCancel(true)
            .setContentIntent(bodyIntent)
            .setPriority(NotificationCompat.PRIORITY_HIGH)

        val btns = step.actions.take(3)
        for (i in btns.indices) {
            val btn = btns[i]
            val pi = buildPromptActionIntent(btn.target, notifId, i + 1, nonce)
            builder.addAction(0, btn.label, pi)
        }

        nm.notify(notifId, builder.build())
    }

    private fun buildPromptActionIntent(
        target: NotifyTarget,
        notifId: Int,
        slot: Int,
        nonce: String,
    ): PendingIntent {
        val reqCode = notifId * 10 + slot
        if (target is NotifyTarget.OpenApp) {
            return PendingIntent.getActivity(
                this,
                reqCode,
                Intent(this, SceneActionActivity::class.java).apply {
                    putExtra(SceneActionActivity.EXTRA_OPEN_APP_PKG, target.packageName)
                    putExtra(SceneActionActivity.EXTRA_DISMISS_NOTIF_ID, notifId)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        if (target is NotifyTarget.OpenKStudio) {
            val safePath = DoorSceneJson.sanitizeKStudioPath(target.path) ?: "/smart-home"
            return PendingIntent.getActivity(
                this,
                reqCode,
                Intent(this, SceneActionActivity::class.java).apply {
                    putExtra(SceneActionActivity.EXTRA_OPEN_KSTUDIO_PATH, safePath)
                    putExtra(SceneActionActivity.EXTRA_DISMISS_NOTIF_ID, notifId)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        if (target is NotifyTarget.RunScene) {
            val targetScene = DoorSceneStore.findScene(applicationContext, target.sceneId)
            if (targetScene?.immediateLaunch() != null) {
                return PendingIntent.getActivity(
                    this,
                    reqCode,
                    Intent(this, SceneActionActivity::class.java).apply {
                        putExtra(SceneActionActivity.EXTRA_SCENE_ID, target.sceneId)
                        putExtra(SceneActionActivity.EXTRA_DISMISS_NOTIF_ID, notifId)
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
        }
        return DoorWidgetProvider.notifActionPendingIntent(
            context = this,
            targetJson = DoorSceneJson.serializeTarget(target),
            dismissNotifId = notifId,
            nonce = nonce,
            requestCode = reqCode,
        )
    }

    private fun openAppOrNotify(packageName: String, label: String) {
        val launchIntent = try {
            packageManager.getLaunchIntentForPackage(packageName)
        } catch (_: Exception) {
            null
        } ?: return

        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        launchOrNotify(launchIntent, "Mở $label", "Chạm để mở ứng dụng ngay")
    }

    private fun openKStudioOrNotify(path: String, label: String) {
        val safePath = DoorSceneJson.sanitizeKStudioPath(path) ?: "/smart-home"
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_URL, safePath)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        launchOrNotify(launchIntent, "Mở $label", "Chạm để mở ngay trong K Studio")
    }

    private fun launchOrNotify(launchIntent: Intent, notifTitle: String, notifText: String) {
        val canDirectLaunch = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(this)
        if (canDirectLaunch) {
            try {
                startActivity(launchIntent)
                return
            } catch (_: Exception) {
                // Fall back to notification below if system blocked background start
            }
        }

        val notifId = nextPromptNotifId()
        val pi = PendingIntent.getActivity(
            this,
            notifId * 10,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val notif = NotificationCompat.Builder(this, CHANNEL_PROMPTS)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(notifTitle)
            .setContentText(notifText)
            .setColor(0xFFCABCA5.toInt())
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        nm.notify(notifId, notif)
    }

    private fun describeKStudioPath(path: String): String =
        when {
            path.contains("tab=camera") -> "K Studio · Camera"
            path.contains("section=widget") -> "K Studio · Widget"
            path.startsWith("/smart-home") -> "K Studio · Công tắc"
            else -> "K Studio"
        }

    private fun resolveAppLabel(packageName: String): String =
        try {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.getApplicationInfo(
                    packageName,
                    PackageManager.ApplicationInfoFlags.of(0),
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getApplicationInfo(packageName, 0)
            }
            packageManager.getApplicationLabel(info).toString()
        } catch (_: Exception) {
            packageName
        }

    private fun describeDoorAction(step: SceneStep.DoorCommand): String =
        when (step.action) {
            "open" -> "Mở cửa"
            "close" -> "Đóng cửa"
            "stop" -> "Dừng cửa"
            "percent" -> "Mở ${step.percent ?: 40}%"
            "open_timed" -> "Mở ${step.durationSec ?: 10}s"
            "lock" -> "Khóa cửa"
            "unlock" -> "Mở khóa"
            else -> step.action
        }

    companion object {
        private const val CHANNEL_PROGRESS = "scene_progress"
        private const val CHANNEL_PROMPTS = "scene_prompts"
        private const val PROGRESS_NOTIF_ID = 1100

        const val EXTRA_SCENE_ID = "scene_id"
        const val EXTRA_SKIP_IMMEDIATE_APP = "skip_immediate_app"

        @Volatile
        var runningSceneName: String? = null
            private set

        @Volatile
        var runningDetail: String? = null
            private set

        private val runSeq = AtomicLong(0L)
        private val promptNotifCounter = AtomicInteger(1200)

        @Volatile
        private var activeThread: Thread? = null

        private fun nextPromptNotifId(): Int =
            1200 + (promptNotifCounter.getAndIncrement() % 500)

        fun startScene(context: Context, sceneId: String, skipImmediateLaunch: Boolean = false) {
            val intent = Intent(context, ScenePipelineService::class.java).apply {
                putExtra(EXTRA_SCENE_ID, sceneId)
                putExtra(EXTRA_SKIP_IMMEDIATE_APP, skipImmediateLaunch)
            }
            ContextCompat.startForegroundService(context.applicationContext, intent)
        }

        fun cancelRunning(context: Context) {
            runSeq.incrementAndGet()
            activeThread?.interrupt()
            activeThread = null
            runningSceneName = null
            runningDetail = null
            context.applicationContext.stopService(Intent(context.applicationContext, ScenePipelineService::class.java))
            DoorWidgetProvider.renderAll(context.applicationContext)
        }

        private fun clearStateAndStop(service: Service) {
            runningSceneName = null
            runningDetail = null
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                service.stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                service.stopForeground(true)
            }
            service.stopSelf()
        }

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_PROGRESS,
                        context.getString(R.string.channel_scene_progress),
                        NotificationManager.IMPORTANCE_LOW,
                    ).apply {
                        setShowBadge(false)
                    },
                )
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_PROMPTS,
                        context.getString(R.string.channel_scene_prompts),
                        NotificationManager.IMPORTANCE_HIGH,
                    ),
                )
            }
        }
    }
}
