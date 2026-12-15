package vn.id.dounus.kstudio

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import java.security.SecureRandom

data class DoorWidgetData(
    val configured: Boolean = false,
    val connected: Boolean = false,
    val deviceId: String = "",
    val deviceName: String = "Cửa cuốn",
    val online: Boolean = false,
    val blocked: Boolean = false,
    val position: Int? = null,
    val motion: String = "unknown",
    val locked: Boolean? = null,
    val presetPercent: Int = 40,
    val lastEventSummary: String = "",
    val lastEventAt: Long = 0L,
    val updatedAt: Long = 0L,
    val authRequired: Boolean = false,
    val errorMessage: String? = null,
    val busyMessage: String? = null,
)

data class PendingConfirm(
    val actionKey: String,
    val label: String,
    val expiresAt: Long,
)

object DoorWidgetJson {
    private fun optNullableInt(obj: JSONObject, key: String): Int? =
        if (obj.has(key) && !obj.isNull(key)) (obj.opt(key) as? Number)?.toInt() else null

    private fun optNullableLong(obj: JSONObject, key: String): Long? =
        if (obj.has(key) && !obj.isNull(key)) (obj.opt(key) as? Number)?.toLong() else null

    private fun optNullableBool(obj: JSONObject, key: String): Boolean? =
        if (obj.has(key) && !obj.isNull(key)) obj.opt(key) as? Boolean else null

    fun parseSnapshotJson(rawJson: String): DoorWidgetData? {
        val root = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return null
        }
        val snap = root.optJSONObject("snapshot") ?: root
        if (!snap.has("configured") && !snap.has("doors")) return null

        val configured = snap.optBoolean("configured", false)
        val connected = snap.optBoolean("connected", false)
        val updatedAt = optNullableLong(snap, "updatedAt") ?: System.currentTimeMillis()
        val doors = snap.optJSONArray("doors")
        val door = if (doors != null && doors.length() > 0) doors.optJSONObject(0) else null

        if (door == null) {
            return DoorWidgetData(
                configured = configured,
                connected = connected,
                updatedAt = updatedAt,
            )
        }

        val deviceId = door.optString("id", "").trim()
        val deviceName = door.optString("name", "").trim().ifEmpty { "Cửa cuốn" }
        val online = door.optBoolean("online", connected)
        val blocked = door.optBoolean("blocked", false)
        val position = optNullableInt(door, "position")?.coerceIn(0, 100)
        val motion = door.optString("motion", "unknown").trim().ifEmpty { "unknown" }
        val locked = optNullableBool(door, "locked")
        val rawPreset = optNullableInt(door, "presetPercent")
        val presetPercent = if (rawPreset != null && rawPreset in 1..99) rawPreset else 40
        var lastEventAt = optNullableLong(door, "lastEventAt") ?: 0L
        var lastEventSummary = ""

        val history = snap.optJSONArray("history")
        if (history != null) {
            for (i in 0 until history.length()) {
                val entry = history.optJSONObject(i) ?: continue
                val entryDevId = entry.optString("deviceId", "")
                if (entryDevId.isEmpty() || entryDevId == deviceId) {
                    val summary = entry.optString("summary", "").trim()
                    if (summary.isNotEmpty()) {
                        lastEventSummary = summary
                        val ts = optNullableLong(entry, "ts") ?: 0L
                        if (ts > 0L) lastEventAt = ts
                        break
                    }
                }
            }
        }

        return DoorWidgetData(
            configured = configured,
            connected = connected,
            deviceId = deviceId,
            deviceName = deviceName,
            online = online,
            blocked = blocked,
            position = position,
            motion = motion,
            locked = locked,
            presetPercent = presetPercent,
            lastEventSummary = lastEventSummary,
            lastEventAt = lastEventAt,
            updatedAt = updatedAt,
        )
    }

    fun toJson(data: DoorWidgetData): String =
        JSONObject().apply {
            put("configured", data.configured)
            put("connected", data.connected)
            put("deviceId", data.deviceId)
            put("deviceName", data.deviceName)
            put("online", data.online)
            put("blocked", data.blocked)
            put("position", data.position ?: JSONObject.NULL)
            put("motion", data.motion)
            put("locked", data.locked ?: JSONObject.NULL)
            put("presetPercent", data.presetPercent)
            put("lastEventSummary", data.lastEventSummary)
            put("lastEventAt", data.lastEventAt)
            put("updatedAt", data.updatedAt)
            put("authRequired", data.authRequired)
            put("errorMessage", data.errorMessage ?: JSONObject.NULL)
            put("busyMessage", data.busyMessage ?: JSONObject.NULL)
        }.toString()

    fun fromStoredJson(rawJson: String): DoorWidgetData? {
        val obj = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return null
        }
        return DoorWidgetData(
            configured = obj.optBoolean("configured", false),
            connected = obj.optBoolean("connected", false),
            deviceId = obj.optString("deviceId", ""),
            deviceName = obj.optString("deviceName", "Cửa cuốn").ifEmpty { "Cửa cuốn" },
            online = obj.optBoolean("online", false),
            blocked = obj.optBoolean("blocked", false),
            position = optNullableInt(obj, "position")?.coerceIn(0, 100),
            motion = obj.optString("motion", "unknown").ifEmpty { "unknown" },
            locked = optNullableBool(obj, "locked"),
            presetPercent = (optNullableInt(obj, "presetPercent") ?: 40).coerceIn(1, 99),
            lastEventSummary = obj.optString("lastEventSummary", ""),
            lastEventAt = optNullableLong(obj, "lastEventAt") ?: 0L,
            updatedAt = optNullableLong(obj, "updatedAt") ?: 0L,
            authRequired = obj.optBoolean("authRequired", false),
            errorMessage = if (obj.has("errorMessage") && !obj.isNull("errorMessage")) {
                obj.optString("errorMessage").takeIf { it.isNotBlank() }
            } else {
                null
            },
            busyMessage = if (obj.has("busyMessage") && !obj.isNull("busyMessage")) {
                obj.optString("busyMessage").takeIf { it.isNotBlank() }
            } else {
                null
            },
        )
    }
}

object DoorWidgetStore {
    private const val PREFS = "kstudio_door_widget"
    private const val KEY_STATE = "state_json"
    private const val KEY_NONCE = "action_nonce"
    private const val KEY_CONFIRM_ACTION = "confirm_action"
    private const val KEY_CONFIRM_LABEL = "confirm_label"
    private const val KEY_CONFIRM_EXPIRES = "confirm_expires"
    private const val KEY_LAST_SYNC = "last_sync_ms"

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun getOrCreateNonce(context: Context): String {
        val p = prefs(context)
        val existing = p.getString(KEY_NONCE, null)
        if (!existing.isNullOrBlank()) return existing
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        val created = Base64.encodeToString(bytes, Base64.NO_WRAP)
        p.edit().putString(KEY_NONCE, created).apply()
        return created
    }

    fun load(context: Context): DoorWidgetData {
        val raw = prefs(context).getString(KEY_STATE, null) ?: return DoorWidgetData()
        return DoorWidgetJson.fromStoredJson(raw) ?: DoorWidgetData()
    }

    fun save(context: Context, data: DoorWidgetData) {
        val editor = prefs(context).edit().putString(KEY_STATE, DoorWidgetJson.toJson(data))
        if (!data.authRequired && data.errorMessage == null && data.busyMessage == null && data.updatedAt > 0L) {
            editor.putLong(KEY_LAST_SYNC, System.currentTimeMillis())
        }
        editor.apply()
    }

    fun setBusy(context: Context, message: String?) {
        val current = load(context)
        save(context, current.copy(busyMessage = message, errorMessage = null))
    }

    fun setError(context: Context, error: String) {
        val current = load(context)
        save(context, current.copy(busyMessage = null, errorMessage = error))
    }

    fun getPendingConfirm(context: Context, nowMs: Long = System.currentTimeMillis()): PendingConfirm? {
        val p = prefs(context)
        val actionKey = p.getString(KEY_CONFIRM_ACTION, null) ?: return null
        val label = p.getString(KEY_CONFIRM_LABEL, null) ?: return null
        val expiresAt = p.getLong(KEY_CONFIRM_EXPIRES, 0L)
        if (expiresAt <= nowMs) {
            clearPendingConfirm(context)
            return null
        }
        return PendingConfirm(actionKey = actionKey, label = label, expiresAt = expiresAt)
    }

    fun setPendingConfirm(
        context: Context,
        actionKey: String,
        label: String,
        ttlMs: Long = 5_000L,
    ): PendingConfirm {
        val expiresAt = System.currentTimeMillis() + ttlMs
        prefs(context).edit()
            .putString(KEY_CONFIRM_ACTION, actionKey)
            .putString(KEY_CONFIRM_LABEL, label)
            .putLong(KEY_CONFIRM_EXPIRES, expiresAt)
            .apply()
        return PendingConfirm(actionKey = actionKey, label = label, expiresAt = expiresAt)
    }

    fun clearPendingConfirm(context: Context) {
        prefs(context).edit()
            .remove(KEY_CONFIRM_ACTION)
            .remove(KEY_CONFIRM_LABEL)
            .remove(KEY_CONFIRM_EXPIRES)
            .apply()
    }

    fun needsAutoRefresh(context: Context, maxAgeMs: Long = 60_000L): Boolean {
        val last = prefs(context).getLong(KEY_LAST_SYNC, 0L)
        return System.currentTimeMillis() - last >= maxAgeMs
    }
}
