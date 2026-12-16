package vn.id.dounus.kstudio

import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Bundle

class SceneActionActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val dismissId = intent.getIntExtra(EXTRA_DISMISS_NOTIF_ID, 0)
        if (dismissId > 0) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.cancel(dismissId)
        }

        val fromWidget = intent.getBooleanExtra(EXTRA_FROM_WIDGET, false)
        val pendingConfirm = DoorWidgetStore.getPendingConfirm(applicationContext)

        val directPkg = intent.getStringExtra(EXTRA_OPEN_APP_PKG)?.trim().orEmpty()
        if (directPkg.isNotEmpty()) {
            DoorWidgetStore.clearPendingConfirm(applicationContext)
            launchPackage(directPkg)
            finish()
            return
        }

        val directKStudioPath = DoorSceneJson.sanitizeKStudioPath(intent.getStringExtra(EXTRA_OPEN_KSTUDIO_PATH))
        if (directKStudioPath != null) {
            DoorWidgetStore.clearPendingConfirm(applicationContext)
            launchKStudio(directKStudioPath)
            finish()
            return
        }

        val sceneId = intent.getStringExtra(EXTRA_SCENE_ID)?.trim().orEmpty()
        if (sceneId.isNotEmpty()) {
            val scene = DoorSceneStore.findScene(applicationContext, sceneId)
            if (scene != null) {
                if (fromWidget) {
                    val state = DoorWidgetStore.load(applicationContext)
                    if (scene.hasDoorStep() && (state.authRequired || state.blocked)) {
                        DoorWidgetStore.clearPendingConfirm(applicationContext)
                        DoorWidgetProvider.renderAll(applicationContext)
                        finish()
                        return
                    }
                    if (scene.confirm2Tap && pendingConfirm?.actionKey != "scene:${scene.id}") {
                        DoorWidgetStore.setPendingConfirm(
                            applicationContext,
                            "scene:${scene.id}",
                            scene.name,
                            5_000L,
                        )
                        DoorWidgetProvider.scheduleConfirmTimeout(applicationContext)
                        DoorWidgetProvider.renderAll(applicationContext)
                        finish()
                        return
                    }
                }
                DoorWidgetStore.clearPendingConfirm(applicationContext)
                val immediate = scene.immediateLaunch()
                val hasMoreWork = !(scene.steps.size == 1 && immediate != null)
                if (hasMoreWork) {
                    ScenePipelineService.startScene(
                        context = this,
                        sceneId = scene.id,
                        skipImmediateLaunch = immediate != null,
                    )
                } else {
                    DoorWidgetProvider.renderAll(applicationContext)
                }
                when (immediate) {
                    is DoorScene.ImmediateLaunch.App -> launchPackage(immediate.packageName)
                    is DoorScene.ImmediateLaunch.KStudio -> launchKStudio(immediate.path)
                    null -> Unit
                }
            }
        }

        finish()
    }

    private fun launchPackage(packageName: String) {
        try {
            val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
            startActivity(launch)
        } catch (_: Exception) {
            // App unavailable or removed
        }
    }

    private fun launchKStudio(path: String) {
        val safePath = DoorSceneJson.sanitizeKStudioPath(path) ?: return
        try {
            val launch = Intent(this, MainActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_URL, safePath)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            startActivity(launch)
        } catch (_: Exception) {
            // Activity launch blocked or unavailable
        }
    }

    companion object {
        const val EXTRA_SCENE_ID = "scene_id"
        const val EXTRA_OPEN_APP_PKG = "open_app_pkg"
        const val EXTRA_OPEN_KSTUDIO_PATH = "open_kstudio_path"
        const val EXTRA_DISMISS_NOTIF_ID = "dismiss_notif_id"
        const val EXTRA_FROM_WIDGET = "from_widget"
    }
}
