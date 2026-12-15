package expo.modules.lanpinnedfetch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.roundToInt

internal class LiveScheduleService : Service() {
  private var currentPayload = JSONObject()
  private var sourcePayload = JSONObject()
  private var notificationFingerprint: List<String>? = null
  private val handler = Handler(Looper.getMainLooper())
  private val boundaryRefresh = Runnable { refreshNotification() }
  private var receiverRegistered = false
  private val timeReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      refreshNotification()
    }
  }

  override fun onCreate() {
    super.onCreate()
    instance = this
    createChannel()
    registerReceiver(timeReceiver, IntentFilter().apply {
      addAction(Intent.ACTION_TIME_TICK)
      addAction(Intent.ACTION_SCREEN_ON)
      addAction(Intent.ACTION_USER_PRESENT)
    })
    receiverRegistered = true
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val freshPayload = intent?.getStringExtra(EXTRA_PAYLOAD)
    val preferences = getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    val payloadJson = freshPayload ?: preferences.getString(KEY_PAYLOAD, null)
    if (payloadJson.isNullOrBlank()) {
      stopSchedule()
      return START_NOT_STICKY
    }

    val payload = try {
      JSONObject(payloadJson)
    } catch (_: Exception) {
      stopSchedule()
      return START_NOT_STICKY
    }
    if (freshPayload != null) payload.put("savedAt", System.currentTimeMillis())
    sourcePayload = payload
    if (!refreshNotification(starting = !running)) return START_NOT_STICKY
    preferences.edit().putString(KEY_PAYLOAD, payload.toString()).apply()
    return START_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    handler.removeCallbacks(boundaryRefresh)
    if (receiverRegistered) unregisterReceiver(timeReceiver)
    receiverRegistered = false
    running = false
    if (instance === this) instance = null
    FloatingCapsuleOverlay.hide()
    super.onDestroy()
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < 26) return
    val channel = NotificationChannel(CHANNEL_ID, "日程常驻状态", NotificationManager.IMPORTANCE_DEFAULT).apply {
      description = "显示当前课程、待办和空窗状态"
      setSound(null, null)
      enableVibration(false)
      vibrationPattern = longArrayOf(0L)
      setShowBadge(false)
    }
    getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
  }

  private fun buildNotification(): Notification {
    val title = currentPayload.optString("title", "时隙协议 · 日程状态")
    val subtitle = currentPayload.optString("subtitle").ifBlank { currentPayload.optString("shortChip") }
    val smallIcon = applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_menu_today
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(smallIcon)
      .setContentTitle(title)
      .setContentText(subtitle)
      .setSubText(currentPayload.optString("shortChip"))
      .setCategory(Notification.CATEGORY_STATUS)
      .setWhen(System.currentTimeMillis())
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setAutoCancel(false)
      .setShowWhen(false)

    val openAction = mapOf(
      "action" to "open",
      "targetPage" to currentPayload.optString("targetPage", defaultPage()),
      "eventId" to currentPayload.optString("eventId").takeIf { it.isNotBlank() },
    )
    builder.setContentIntent(actionPendingIntent(openAction, 0))

    val actions = currentPayload.optJSONArray("actions")
    val declaredActions = mutableListOf<Map<String, String>>()
    if (actions != null) {
      for (index in 0 until actions.length()) {
        val action = actions.optJSONObject(index) ?: continue
        val actionId = action.optString("action").takeIf { it.isNotBlank() } ?: continue
        val label = action.optString("label").takeIf { it.isNotBlank() } ?: continue
        declaredActions += buildMap {
          put("action", actionId)
          put("label", label)
          action.optString("targetPage").takeIf { it.isNotBlank() }?.let { put("targetPage", it) }
          action.optString("eventId").takeIf { it.isNotBlank() }?.let { put("eventId", it) }
        }
      }
    }

    addAction(builder, "open", "打开应用", openAction, 0)
    declaredActions.take(2).forEachIndexed { index, action ->
      addAction(builder, action["action"] ?: "open", action["label"] ?: "打开", action, index + 1)
    }
    if (declaredActions.size < 2) {
      addAction(builder, "hide", "隐藏", mapOf("action" to "hide"), 3)
    }

    val targetMs = currentPayload.optLong("countdownTargetMs", 0L)
    if (targetMs > System.currentTimeMillis()) {
      builder.setWhen(targetMs)
        .setShowWhen(true)
        .setUsesChronometer(true)
        .setChronometerCountDown(true)
    }
    val progress = currentPayload.optInt("progressPct", 0).coerceIn(0, 100)
    builder.setProgress(100, progress, false)

    if (Build.VERSION.SDK_INT >= 36) {
      return buildPromotedNotification(title, progress)
    }
    return builder.build()
  }

  private fun buildPromotedNotification(title: String, progress: Int): Notification {
    val builder = Notification.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_menu_today)
      .setContentTitle(title)
      .setContentText(currentPayload.optString("subtitle").ifBlank { currentPayload.optString("shortChip") })
      .setSubText(currentPayload.optString("shortChip"))
      .setCategory(Notification.CATEGORY_STATUS)
      .setWhen(System.currentTimeMillis())
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setAutoCancel(false)
      .setRequestPromotedOngoing(true)
      .setShortCriticalText(currentPayload.optString("shortChip").take(12))
      .setStyle(Notification.ProgressStyle().setProgress(progress).setStyledByProgress(true))
      .setContentIntent(actionPendingIntent(mapOf(
        "action" to "open",
        "targetPage" to currentPayload.optString("targetPage", defaultPage()),
        "eventId" to currentPayload.optString("eventId").takeIf { it.isNotBlank() },
      ), 0))

    val actions = currentPayload.optJSONArray("actions")
    val openAction = mapOf(
      "action" to "open",
      "targetPage" to currentPayload.optString("targetPage", defaultPage()),
      "eventId" to currentPayload.optString("eventId").takeIf { it.isNotBlank() },
    )
    addPromotedAction(builder, "open", "打开应用", openAction, 0)
    var count = 1
    if (actions != null) {
      for (index in 0 until minOf(2, actions.length())) {
        val action = actions.optJSONObject(index) ?: continue
        val actionId = action.optString("action").takeIf { it.isNotBlank() } ?: continue
        val label = action.optString("label").takeIf { it.isNotBlank() } ?: continue
        val values = mutableMapOf("action" to actionId, "label" to label)
        action.optString("targetPage").takeIf { it.isNotBlank() }?.let { values["targetPage"] = it }
        action.optString("eventId").takeIf { it.isNotBlank() }?.let { values["eventId"] = it }
        addPromotedAction(builder, actionId, label, values, index + 1)
        count += 1
      }
    }
    if (count < 3) addPromotedAction(builder, "hide", "隐藏", mapOf("action" to "hide"), 3)

    val targetMs = currentPayload.optLong("countdownTargetMs", 0L)
    if (targetMs > System.currentTimeMillis()) {
      builder.setWhen(targetMs)
        .setShowWhen(true)
        .setUsesChronometer(true)
        .setChronometerCountDown(true)
    }
    return builder.build()
  }

  private fun defaultPage(): String = if (currentPayload.optString("phase") == "focus"
    || currentPayload.optString("phase") == "trip") "trip" else "slots"

  private fun addAction(
    builder: NotificationCompat.Builder,
    action: String,
    label: String,
    values: Map<String, String?>,
    requestCode: Int,
  ) {
    val intent = actionPendingIntent(values + ("action" to action), requestCode)
    builder.addAction(NotificationCompat.Action.Builder(android.R.drawable.ic_menu_view, label, intent).build())
  }

  private fun addPromotedAction(
    builder: Notification.Builder,
    action: String,
    label: String,
    values: Map<String, String?>,
    requestCode: Int,
  ) {
    builder.addAction(Notification.Action.Builder(
      android.R.drawable.ic_menu_view,
      label,
      actionPendingIntent(values + ("action" to action), requestCode),
    ).build())
  }

  private fun actionPendingIntent(values: Map<String, String?>, requestCode: Int): PendingIntent {
    val action = values["action"]
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val code = requestCode + (action?.hashCode() ?: 0)
    if (action == "hide") {
      val intent = Intent(this, LiveScheduleActionReceiver::class.java)
        .putExtra(LiveScheduleActionReceiver.EXTRA_ACTION, action)
      return PendingIntent.getBroadcast(this, code, intent, flags)
    }
    val intent = requireNotNull(packageManager.getLaunchIntentForPackage(packageName))
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      .putExtra(LiveScheduleActionReceiver.EXTRA_ACTION, action)
    values["targetPage"]?.let { intent.putExtra(LiveScheduleActionReceiver.EXTRA_TARGET_PAGE, it) }
    values["eventId"]?.let { intent.putExtra(LiveScheduleActionReceiver.EXTRA_EVENT_ID, it) }
    return PendingIntent.getActivity(this, code, intent, flags)
  }

  private fun updateOverlay() {
    if (currentPayload.optBoolean("overlayEnabled")
      && Settings.canDrawOverlays(this)
      && !appInForeground
      && currentPayload.optString("phase") != "quiet"
    ) {
      FloatingCapsuleOverlay.show(this, sourcePayload)
    } else {
      FloatingCapsuleOverlay.hide()
    }
  }

  private fun stopSchedule() {
    running = false
    handler.removeCallbacks(boundaryRefresh)
    notificationFingerprint = null
    FloatingCapsuleOverlay.hide()
    stopForeground(STOP_FOREGROUND_REMOVE)
    getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().remove(KEY_PAYLOAD).apply()
    stopSelf()
  }

  private fun refreshNotification(starting: Boolean = false): Boolean {
    if (!running && !starting) return false
    val now = System.currentTimeMillis()
    currentPayload = renderAt(sourcePayload, now) ?: run {
      stopSchedule()
      return false
    }
    val fingerprint = listOf("phase", "title", "subtitle", "shortChip", "countdownTargetMs",
      "progressPct", "targetPage", "eventId", "actions").map { currentPayload.optString(it) }
    return try {
      if (starting) {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= 34) {
          startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else startForeground(NOTIFICATION_ID, notification)
        running = true
      } else if (fingerprint != notificationFingerprint) {
        NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification())
      }
      notificationFingerprint = fingerprint
      updateOverlay()
      handler.removeCallbacks(boundaryRefresh)
      val boundary = currentPayload.optLong("endMs")
      if (boundary > now) handler.postDelayed(boundaryRefresh, boundary - now)
      true
    } catch (_: Exception) {
      stopSchedule()
      false
    }
  }

  internal fun handleQuickAction(action: String) {
    if (action == "hide") stopSchedule()
  }

  companion object {
    const val CHANNEL_ID = "slotgrid_live_schedule"
    private const val NOTIFICATION_ID = 21_013
    private const val EXTRA_PAYLOAD = "slotgrid.live.payload"
    private const val PREFERENCES = "slotgrid_live_schedule"
    private const val KEY_PAYLOAD = "payload"

    @Volatile private var instance: LiveScheduleService? = null
    @Volatile private var running = false
    @Volatile private var appInForeground = false

    fun isRunning(): Boolean = running

    fun update(context: Context, payload: JSONObject) {
      if (renderAt(payload, System.currentTimeMillis()) == null) {
        stop(context)
        return
      }
      val appContext = context.applicationContext
      val intent = Intent(appContext, LiveScheduleService::class.java).putExtra(EXTRA_PAYLOAD, payload.toString())
      try {
        if (Build.VERSION.SDK_INT >= 26) appContext.startForegroundService(intent) else appContext.startService(intent)
      } catch (_: Exception) {
        running = false
        FloatingCapsuleOverlay.hide()
      }
    }

    fun stop(context: Context) {
      val appContext = context.applicationContext
      appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().remove(KEY_PAYLOAD).apply()
      instance?.stopSchedule()
      try {
        appContext.stopService(Intent(appContext, LiveScheduleService::class.java))
      } catch (_: Exception) {
        running = false
        FloatingCapsuleOverlay.hide()
      }
    }

    fun setAppForeground(context: Context, inForeground: Boolean) {
      appInForeground = inForeground
      Handler(Looper.getMainLooper()).post {
        instance?.refreshNotification() ?: FloatingCapsuleOverlay.hide()
      }
    }

    private fun minutes(ms: Long): Long = ceil(ms.coerceAtLeast(0) / 60_000.0).toLong()

    internal fun renderAt(source: JSONObject, now: Long): JSONObject? {
      val phase = source.optString("phase")
      if (source.optBoolean("active") && (phase == "focus" || phase == "trip")) {
        val paused = source.optString("status") == "paused"
        val sampled = source.optLong("sampledAtMs", source.optLong("savedAt", now))
        val elapsed = source.optLong("elapsedMs") + if (paused) 0L else (now - sampled).coerceAtLeast(0L)
        val budget = (source.optLong("plannedMin") + source.optLong("extraMin")).coerceAtLeast(1L) * 60_000L
        val remaining = budget - elapsed
        val chip = when {
          paused -> "已暂停"
          remaining < 0 -> "超时+" + minutes(-remaining) + "m"
          phase == "focus" -> "专注" + elapsed / 60_000 + "m"
          else -> "途经" + minutes(remaining) + "m"
        }
        return JSONObject(source.toString())
          .put("shortChip", chip)
          .put("progressPct", ((elapsed.toDouble() / budget) * 100).roundToInt().coerceIn(0, 100))
          .put("countdownTargetMs", if (!paused && remaining > 0) now + remaining else JSONObject.NULL)
      }

      val timeline = source.optJSONArray("todayTimeline")?.takeIf { source.optInt("todayTimelineVersion") == 1 }
      if (timeline == null) {
        val saved = source.optLong("savedAt", now)
        val target = source.optLong("countdownTargetMs")
        return source.takeIf { it.optBoolean("active") && phase != "quiet"
          && now - saved in 0L..21_600_000L && (target == 0L || target > now) }
      }
      val remainingSegments = (0 until timeline.length()).mapNotNull { timeline.optJSONObject(it) }
        .filter { it.optLong("endMs") > now }
      if (remainingSegments.none { it.optString("phase") != "quiet" }) return null
      val segment = remainingSegments.firstOrNull { it.optLong("startMs") <= now }
        ?: return null
      val target = segment.optLong("countdownTargetMs")
      val remaining = minutes(target - now)
      val segmentPhase = segment.optString("phase")
      val prefix = segment.optString("shortChipPrefix")
      val chip = when (segmentPhase) {
        "quiet" -> ""
        "upcoming" -> remaining.toString() + segment.optString("shortChipSuffix")
        else -> prefix + remaining + "m"
      }
      val start = segment.optLong("startedAtMs", segment.optLong("startMs"))
      val progress = if (target <= start || segmentPhase == "upcoming") 0
        else ((now - start) * 100.0 / (target - start)).roundToInt().coerceIn(0, 100)
      return JSONObject(segment.toString())
        .put("overlayEnabled", source.optBoolean("overlayEnabled"))
        .put("title", segment.optString("title").replace("{minutes}", remaining.toString()))
        .put("shortChip", chip)
        .put("progressPct", progress)
    }

    fun handleQuickAction(action: String) {
      instance?.handleQuickAction(action)
    }
  }
}
