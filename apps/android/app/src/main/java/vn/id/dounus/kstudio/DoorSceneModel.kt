package vn.id.dounus.kstudio

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class DoorSceneConfig(
    val version: Int = 1,
    val widgetBg: String = "transparent",
    val scenes: List<DoorScene> = emptyList(),
)

data class DoorScene(
    val id: String,
    val name: String,
    val color: String = "neutral",
    val icon: String = "auto",
    val showOnWidget: Boolean = true,
    val confirm2Tap: Boolean = true,
    val steps: List<SceneStep> = emptyList(),
) {
    fun resolvedIconKey(): String {
        if (icon != "auto" && icon.isNotBlank()) return icon
        val firstDoor = steps.firstOrNull { it is SceneStep.DoorCommand } as? SceneStep.DoorCommand
        val openKStudio = steps.firstOrNull { it is SceneStep.OpenKStudio } as? SceneStep.OpenKStudio
        if (openKStudio != null && firstDoor == null) {
            val hay = "${openKStudio.path} ${openKStudio.label} $name".lowercase()
            return if (hay.contains("camera") || hay.contains("cam")) {
                "camera"
            } else {
                "app"
            }
        }
        val openApp = steps.firstOrNull { it is SceneStep.OpenApp } as? SceneStep.OpenApp
        if (openApp != null && firstDoor == null) {
            val hay = "${openApp.packageName} ${openApp.appLabel} $name".lowercase()
            return if (
                hay.contains("cam") ||
                hay.contains("ezviz") ||
                hay.contains("imou") ||
                hay.contains("tapo") ||
                hay.contains("hik") ||
                hay.contains("mihome") ||
                hay.contains("hanet") ||
                hay.contains("delivery")
            ) {
                "camera"
            } else {
                "app"
            }
        }
        if (firstDoor != null && steps.size == 1) {
            return when (firstDoor.action) {
                "open" -> "open"
                "close" -> "close"
                "stop" -> "stop"
                "percent" -> "percent"
                "open_timed" -> "timer"
                "lock" -> "lock"
                "unlock" -> "unlock"
                else -> "bolt"
            }
        }
        if (steps.any { it is SceneStep.Notify } && firstDoor == null) return "bell"
        return "bolt"
    }

    sealed class ImmediateLaunch {
        data class App(val packageName: String) : ImmediateLaunch()
        data class KStudio(val path: String) : ImmediateLaunch()
    }

    fun immediateLaunch(): ImmediateLaunch? {
        for (step in steps) {
            when (step) {
                is SceneStep.Delay -> return null
                is SceneStep.OpenApp -> return step.packageName.takeIf { it.isNotBlank() }?.let { ImmediateLaunch.App(it) }
                is SceneStep.OpenKStudio -> return DoorSceneJson.sanitizeKStudioPath(step.path)?.let { ImmediateLaunch.KStudio(it) }
                is SceneStep.DoorCommand, is SceneStep.Notify -> Unit
            }
        }
        return null
    }

    fun hasDoorStep(): Boolean = steps.any { it is SceneStep.DoorCommand }

    fun isSingleDoorStep(): Boolean = steps.size == 1 && steps[0] is SceneStep.DoorCommand
}

sealed class SceneStep {
    data class DoorCommand(
        val action: String,
        val percent: Int? = null,
        val durationSec: Int? = null,
    ) : SceneStep()

    data class Delay(val seconds: Int) : SceneStep()

    data class Notify(
        val title: String,
        val message: String,
        val actions: List<NotifyActionBtn> = emptyList(),
    ) : SceneStep()

    data class OpenApp(
        val packageName: String,
        val appLabel: String = "",
    ) : SceneStep()

    data class OpenKStudio(
        val path: String = "/smart-home?tab=camera",
        val label: String = "",
    ) : SceneStep()
}

data class NotifyActionBtn(
    val id: String,
    val label: String,
    val target: NotifyTarget,
)

sealed class NotifyTarget {
    data class DoorCommand(
        val action: String,
        val percent: Int? = null,
        val durationSec: Int? = null,
    ) : NotifyTarget()

    data class RunScene(val sceneId: String) : NotifyTarget()

    data class OpenApp(
        val packageName: String,
        val appLabel: String = "",
    ) : NotifyTarget()

    data class OpenKStudio(
        val path: String = "/smart-home?tab=camera",
        val label: String = "",
    ) : NotifyTarget()

    data object Dismiss : NotifyTarget()
}

object DoorSceneJson {
    private val VALID_DOOR_ACTIONS = setOf(
        "open",
        "close",
        "stop",
        "percent",
        "open_timed",
        "lock",
        "unlock",
    )
    private val VALID_COLORS = setOf("primary", "stop", "emerald", "amber", "neutral")
    private val VALID_ICONS = setOf(
        "auto",
        "open",
        "close",
        "stop",
        "percent",
        "timer",
        "lock",
        "unlock",
        "camera",
        "app",
        "bell",
        "bolt",
    )
    private val VALID_WIDGET_BGS = setOf("transparent", "glass", "dark")
    private const val MAX_SCENES = 24
    private const val MAX_STEPS_PER_SCENE = 20
    private const val MAX_NOTIFY_ACTIONS = 3

    private fun optNullableInt(obj: JSONObject, key: String): Int? =
        if (obj.has(key) && !obj.isNull(key)) (obj.opt(key) as? Number)?.toInt() else null

    fun sanitizeKStudioPath(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || !trimmed.startsWith("/") || trimmed.startsWith("//")) return null
        if (trimmed.contains('\\') || trimmed.any { it.code < 0x20 || it.code == 0x7F }) return null
        if (trimmed.length > 200) return null
        return trimmed
    }

    fun parseConfig(rawJson: String): DoorSceneConfig? {
        val root = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return null
        }
        val arr = root.optJSONArray("scenes") ?: return null
        val scenes = ArrayList<DoorScene>(arr.length().coerceAtMost(MAX_SCENES))
        val seenIds = HashSet<String>()

        for (i in 0 until arr.length()) {
            if (scenes.size >= MAX_SCENES) break
            val obj = arr.optJSONObject(i) ?: continue
            val scene = parseScene(obj, i) ?: continue
            if (!seenIds.add(scene.id)) continue
            scenes.add(scene)
        }

        val rawBg = root.optString("widgetBg", "transparent").trim().lowercase()
        val widgetBg = if (rawBg in VALID_WIDGET_BGS) rawBg else "transparent"

        return DoorSceneConfig(
            version = (optNullableInt(root, "version") ?: 1).coerceAtLeast(1),
            widgetBg = widgetBg,
            scenes = scenes,
        )
    }

    private fun parseScene(obj: JSONObject, index: Int): DoorScene? {
        val id = obj.optString("id", "").trim().ifEmpty { "scene_${index + 1}" }
        val name = obj.optString("name", "").trim()
        if (name.isEmpty()) return null
        val rawColor = obj.optString("color", "neutral").trim().lowercase()
        val color = if (rawColor in VALID_COLORS) rawColor else "neutral"
        val rawIcon = obj.optString("icon", "auto").trim().lowercase()
        val icon = if (rawIcon in VALID_ICONS) rawIcon else "auto"
        val showOnWidget = obj.optBoolean("showOnWidget", true)
        val confirm2Tap = obj.optBoolean("confirm2Tap", true)

        val stepsArr = obj.optJSONArray("steps") ?: JSONArray()
        val steps = ArrayList<SceneStep>(stepsArr.length().coerceAtMost(MAX_STEPS_PER_SCENE))
        for (i in 0 until stepsArr.length()) {
            if (steps.size >= MAX_STEPS_PER_SCENE) break
            val stepObj = stepsArr.optJSONObject(i) ?: continue
            val step = parseStep(stepObj) ?: continue
            steps.add(step)
        }
        if (steps.isEmpty()) return null

        return DoorScene(
            id = id,
            name = name.take(40),
            color = color,
            icon = icon,
            showOnWidget = showOnWidget,
            confirm2Tap = confirm2Tap,
            steps = steps,
        )
    }

    private fun parseStep(obj: JSONObject): SceneStep? {
        return when (obj.optString("type", "").trim()) {
            "door" -> {
                val action = obj.optString("action", "").trim()
                if (action !in VALID_DOOR_ACTIONS) return null
                val percent = if (action == "percent") {
                    (optNullableInt(obj, "percent") ?: 40).coerceIn(0, 100)
                } else {
                    null
                }
                val durationSec = if (action == "open_timed") {
                    (optNullableInt(obj, "durationSec") ?: 10).coerceIn(2, 60)
                } else {
                    null
                }
                SceneStep.DoorCommand(action = action, percent = percent, durationSec = durationSec)
            }
            "delay" -> {
                val sec = (optNullableInt(obj, "seconds") ?: 5).coerceIn(1, 3600)
                SceneStep.Delay(seconds = sec)
            }
            "notify" -> {
                val title = obj.optString("title", "").trim().ifEmpty { "K Studio · Cửa cuốn" }.take(80)
                val message = obj.optString("message", "").trim().take(240)
                val actionsArr = obj.optJSONArray("actions") ?: JSONArray()
                val actions = ArrayList<NotifyActionBtn>(MAX_NOTIFY_ACTIONS)
                for (i in 0 until actionsArr.length()) {
                    if (actions.size >= MAX_NOTIFY_ACTIONS) break
                    val btnObj = actionsArr.optJSONObject(i) ?: continue
                    val label = btnObj.optString("label", "").trim().take(32)
                    if (label.isEmpty()) continue
                    val btnId = btnObj.optString("id", "").trim().ifEmpty { "btn_${i + 1}" }
                    val targetObj = btnObj.optJSONObject("target") ?: continue
                    val target = parseTarget(targetObj) ?: continue
                    actions.add(NotifyActionBtn(id = btnId, label = label, target = target))
                }
                SceneStep.Notify(title = title, message = message, actions = actions)
            }
            "open_app" -> {
                val pkg = obj.optString("packageName", "").trim()
                if (pkg.isEmpty()) return null
                val label = obj.optString("appLabel", "").trim().take(60)
                SceneStep.OpenApp(packageName = pkg, appLabel = label)
            }
            "open_kstudio" -> {
                val path = sanitizeKStudioPath(obj.optString("path", "")) ?: return null
                val label = obj.optString("label", "").trim().take(60)
                SceneStep.OpenKStudio(path = path, label = label)
            }
            else -> null
        }
    }

    fun parseTarget(obj: JSONObject): NotifyTarget? {
        return when (obj.optString("type", "").trim()) {
            "door" -> {
                val action = obj.optString("action", "").trim()
                if (action !in VALID_DOOR_ACTIONS) return null
                val percent = if (action == "percent") {
                    (optNullableInt(obj, "percent") ?: 40).coerceIn(0, 100)
                } else {
                    null
                }
                val durationSec = if (action == "open_timed") {
                    (optNullableInt(obj, "durationSec") ?: 10).coerceIn(2, 60)
                } else {
                    null
                }
                NotifyTarget.DoorCommand(action = action, percent = percent, durationSec = durationSec)
            }
            "run_scene" -> {
                val sceneId = obj.optString("sceneId", "").trim()
                if (sceneId.isEmpty()) return null
                NotifyTarget.RunScene(sceneId = sceneId)
            }
            "open_app" -> {
                val pkg = obj.optString("packageName", "").trim()
                if (pkg.isEmpty()) return null
                val label = obj.optString("appLabel", "").trim().take(60)
                NotifyTarget.OpenApp(packageName = pkg, appLabel = label)
            }
            "open_kstudio" -> {
                val path = sanitizeKStudioPath(obj.optString("path", "")) ?: return null
                val label = obj.optString("label", "").trim().take(60)
                NotifyTarget.OpenKStudio(path = path, label = label)
            }
            "dismiss" -> NotifyTarget.Dismiss
            else -> null
        }
    }

    fun parseTargetString(raw: String?): NotifyTarget? {
        if (raw.isNullOrBlank()) return null
        val obj = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        return parseTarget(obj)
    }

    fun serializeTarget(target: NotifyTarget): String =
        targetToJson(target).toString()

    private fun targetToJson(target: NotifyTarget): JSONObject =
        JSONObject().apply {
            when (target) {
                is NotifyTarget.DoorCommand -> {
                    put("type", "door")
                    put("action", target.action)
                    if (target.percent != null) put("percent", target.percent)
                    if (target.durationSec != null) put("durationSec", target.durationSec)
                }
                is NotifyTarget.RunScene -> {
                    put("type", "run_scene")
                    put("sceneId", target.sceneId)
                }
                is NotifyTarget.OpenApp -> {
                    put("type", "open_app")
                    put("packageName", target.packageName)
                    if (target.appLabel.isNotEmpty()) put("appLabel", target.appLabel)
                }
                is NotifyTarget.OpenKStudio -> {
                    put("type", "open_kstudio")
                    put("path", target.path)
                    if (target.label.isNotEmpty()) put("label", target.label)
                }
                NotifyTarget.Dismiss -> put("type", "dismiss")
            }
        }

    fun toJson(config: DoorSceneConfig): String =
        JSONObject().apply {
            put("version", config.version)
            put("widgetBg", config.widgetBg)
            val scenesArr = JSONArray()
            for (scene in config.scenes) {
                scenesArr.put(
                    JSONObject().apply {
                        put("id", scene.id)
                        put("name", scene.name)
                        put("color", scene.color)
                        put("icon", scene.icon)
                        put("showOnWidget", scene.showOnWidget)
                        put("confirm2Tap", scene.confirm2Tap)
                        val stepsArr = JSONArray()
                        for (step in scene.steps) {
                            stepsArr.put(stepToJson(step))
                        }
                        put("steps", stepsArr)
                    },
                )
            }
            put("scenes", scenesArr)
        }.toString()

    private fun stepToJson(step: SceneStep): JSONObject =
        JSONObject().apply {
            when (step) {
                is SceneStep.DoorCommand -> {
                    put("type", "door")
                    put("action", step.action)
                    if (step.percent != null) put("percent", step.percent)
                    if (step.durationSec != null) put("durationSec", step.durationSec)
                }
                is SceneStep.Delay -> {
                    put("type", "delay")
                    put("seconds", step.seconds)
                }
                is SceneStep.Notify -> {
                    put("type", "notify")
                    put("title", step.title)
                    put("message", step.message)
                    val actionsArr = JSONArray()
                    for (btn in step.actions) {
                        actionsArr.put(
                            JSONObject().apply {
                                put("id", btn.id)
                                put("label", btn.label)
                                put("target", targetToJson(btn.target))
                            },
                        )
                    }
                    put("actions", actionsArr)
                }
                is SceneStep.OpenApp -> {
                    put("type", "open_app")
                    put("packageName", step.packageName)
                    if (step.appLabel.isNotEmpty()) put("appLabel", step.appLabel)
                }
                is SceneStep.OpenKStudio -> {
                    put("type", "open_kstudio")
                    put("path", step.path)
                    if (step.label.isNotEmpty()) put("label", step.label)
                }
            }
        }
}

object DoorSceneStore {
    private const val PREFS = "kstudio_door_scenes"
    private const val KEY_CONFIG = "scenes_json"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun defaultConfig(presetPercent: Int = 40): DoorSceneConfig {
        val pct = presetPercent.coerceIn(1, 99)
        return DoorSceneConfig(
            version = 1,
            scenes = listOf(
                DoorScene(
                    id = "default_open",
                    name = "Mở",
                    color = "primary",
                    showOnWidget = true,
                    confirm2Tap = true,
                    steps = listOf(SceneStep.DoorCommand(action = "open")),
                ),
                DoorScene(
                    id = "default_stop",
                    name = "Dừng",
                    color = "stop",
                    showOnWidget = true,
                    confirm2Tap = false,
                    steps = listOf(SceneStep.DoorCommand(action = "stop")),
                ),
                DoorScene(
                    id = "default_percent",
                    name = "$pct%",
                    color = "neutral",
                    showOnWidget = true,
                    confirm2Tap = true,
                    steps = listOf(SceneStep.DoorCommand(action = "percent", percent = pct)),
                ),
                DoorScene(
                    id = "default_close",
                    name = "Đóng",
                    color = "neutral",
                    showOnWidget = true,
                    confirm2Tap = true,
                    steps = listOf(SceneStep.DoorCommand(action = "close")),
                ),
                DoorScene(
                    id = "default_timed",
                    name = "Mở 10s",
                    color = "amber",
                    showOnWidget = true,
                    confirm2Tap = true,
                    steps = listOf(SceneStep.DoorCommand(action = "open_timed", durationSec = 10)),
                ),
            ),
        )
    }

    fun load(context: Context): DoorSceneConfig {
        val raw = prefs(context).getString(KEY_CONFIG, null)
        if (!raw.isNullOrBlank()) {
            DoorSceneJson.parseConfig(raw)?.let { return it }
        }
        val preset = DoorWidgetStore.load(context).presetPercent
        val fallback = defaultConfig(preset)
        prefs(context).edit().putString(KEY_CONFIG, DoorSceneJson.toJson(fallback)).apply()
        return fallback
    }

    fun loadRawJson(context: Context): String {
        val cfg = load(context)
        return DoorSceneJson.toJson(cfg)
    }

    fun saveRawJson(context: Context, rawJson: String): Boolean {
        val parsed = DoorSceneJson.parseConfig(rawJson) ?: return false
        prefs(context).edit().putString(KEY_CONFIG, DoorSceneJson.toJson(parsed)).apply()
        return true
    }

    fun reset(context: Context): String {
        val preset = DoorWidgetStore.load(context).presetPercent
        val cfg = defaultConfig(preset)
        val json = DoorSceneJson.toJson(cfg)
        prefs(context).edit().putString(KEY_CONFIG, json).apply()
        return json
    }

    fun findScene(context: Context, sceneId: String): DoorScene? =
        load(context).scenes.firstOrNull { it.id == sceneId }

    fun getWidgetScenes(context: Context): List<DoorScene> =
        load(context).scenes.filter { it.showOnWidget }
}
