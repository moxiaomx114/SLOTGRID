package expo.modules.lanpinnedfetch

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Process
import android.os.ResultReceiver
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.IOException

internal const val ACTION_UPDATE = "slotgrid.live.update"
internal const val ACTION_STOP = "slotgrid.live.stop"
internal const val ACTION_FOREGROUND = "slotgrid.live.setAppForeground"
internal const val ACTION_QUICK = "slotgrid.live.quickAction"
internal const val EXTRA_PAYLOAD = "slotgrid.live.payload"
internal const val EXTRA_RECEIVER = "slotgrid.live.receiver"
private const val STATE_NAME = "live_runtime_state.json"

internal fun liveCommand(context: Context, action: String, payload: JSONObject = JSONObject()): Intent =
  Intent(context, LiveScheduleService::class.java).setAction(action)
    .putExtra(EXTRA_PAYLOAD, payload.toString())

internal fun sendLiveCommand(context: Context, command: Intent, receiver: ResultReceiver? = null) {
  if (receiver != null) command.putExtra(EXTRA_RECEIVER, receiver)
  try {
    val component = if (command.action == ACTION_UPDATE && Build.VERSION.SDK_INT >= 26) {
      context.startForegroundService(command)
    } else {
      context.startService(command)
    }
    if (component == null) receiver?.send(1, null)
  } catch (error: RuntimeException) {
    Log.w("LiveSchedule", "Cannot deliver ${command.action}", error)
    receiver?.send(1, null)
  }
}

// Only the service writes this file. Readers always see a complete generation.
internal fun writeLiveState(context: Context, active: Boolean, overlay: Boolean, foreground: Boolean) {
  val file = File(context.filesDir, STATE_NAME)
  val temp = File(context.filesDir, "$STATE_NAME.tmp")
  val state = JSONObject()
    .put("pid", Process.myPid())
    .put("liveActive", active)
    .put("overlayActive", active && overlay)
    .put("appInForeground", foreground)
    .put("updatedAt", System.currentTimeMillis())
  try {
    temp.writeText(state.toString())
    if (!temp.renameTo(file)) throw IOException("Cannot replace live state")
  } catch (error: IOException) {
    temp.delete()
    Log.w("LiveSchedule", "Cannot publish live state", error)
  }
}

@Suppress("DEPRECATION")
internal fun readLiveState(context: Context): JSONObject? {
  val state = runCatching { JSONObject(File(context.filesDir, STATE_NAME).readText()) }.getOrNull()
    ?: return null
  if (!state.optBoolean("liveActive")) return null
  // Android O+ still exposes the caller's own services. A cached process alone is insufficient.
  val manager = context.getSystemService(ActivityManager::class.java)
  return state.takeIf {
    manager.getRunningServices(Int.MAX_VALUE).any { service ->
      service.service.className == LiveScheduleService::class.java.name &&
        service.pid == state.optInt("pid") && service.foreground && service.started
    }
  }
}
