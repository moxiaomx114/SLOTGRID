package expo.modules.lanpinnedfetch

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper

internal class LiveScheduleActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val actionIntent = intent ?: return
    val action = actionIntent.getStringExtra(EXTRA_ACTION)?.takeIf { it.isNotBlank() } ?: return
    if (action == "hide") {
      sendLiveCommand(context, liveCommand(context, ACTION_STOP))
      return
    }
    val targetPage = actionIntent.getStringExtra(EXTRA_TARGET_PAGE)
    val eventId = actionIntent.getStringExtra(EXTRA_EVENT_ID)
    try {
      val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      if (launchIntent == null) {
        LiveScheduleActionRelay.emit(action, targetPage, eventId)
        return
      }
      launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        .putExtra(EXTRA_ACTION, action)
      if (!targetPage.isNullOrBlank()) launchIntent.putExtra(EXTRA_TARGET_PAGE, targetPage)
      if (!eventId.isNullOrBlank()) launchIntent.putExtra(EXTRA_EVENT_ID, eventId)
      context.startActivity(launchIntent)
    } catch (_: Exception) {
      LiveScheduleActionRelay.emit(action, targetPage, eventId)
    }
  }

  companion object {
    const val EXTRA_ACTION = "slotgrid.live.action"
    const val EXTRA_TARGET_PAGE = "slotgrid.live.targetPage"
    const val EXTRA_EVENT_ID = "slotgrid.live.eventId"
  }
}

internal object LiveScheduleActionRelay {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val pending = mutableListOf<Map<String, Any?>>()
  @Volatile private var listener: ((Map<String, Any?>) -> Unit)? = null

  @Synchronized
  fun install(callback: (Map<String, Any?>) -> Unit) {
    listener = callback
    val backlog = pending.toList()
    pending.clear()
    backlog.forEach { event -> mainHandler.post { callback(event) } }
  }

  @Synchronized
  fun clear() {
    listener = null
  }

  @Synchronized
  fun emit(action: String, targetPage: String?, eventId: String?) {
    val event = buildMap<String, Any?> {
      put("action", action)
      if (!targetPage.isNullOrBlank()) put("targetPage", targetPage)
      if (!eventId.isNullOrBlank()) put("eventId", eventId)
    }
    val callback = listener
    if (callback == null) {
      pending += event
    } else {
      mainHandler.post { callback(event) }
    }
  }
}
