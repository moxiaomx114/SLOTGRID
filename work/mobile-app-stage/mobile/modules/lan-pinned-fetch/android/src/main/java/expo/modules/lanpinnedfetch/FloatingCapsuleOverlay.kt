package expo.modules.lanpinnedfetch

import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.WindowInsets
import android.view.ViewConfiguration
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import org.json.JSONObject
import kotlin.math.abs

internal object FloatingCapsuleOverlay {
  private const val PREFERENCES = "slotgrid_live_overlay"
  private const val KEY_Y = "y"
  private const val KEY_RIGHT = "right"

  private val handler = Handler(Looper.getMainLooper())
  private var manager: WindowManager? = null
  private var root: LinearLayout? = null
  private var params: WindowManager.LayoutParams? = null
  private var payload: JSONObject? = null
  private var chipView: TextView? = null
  private var titleView: TextView? = null
  private var subtitleView: TextView? = null
  private var progressView: ProgressBar? = null
  private enum class Mode(val widthDp: Int) { DOCKED(16), COMPACT(236), EXPANDED(276) }
  private enum class Axis { NONE, HORIZONTAL, VERTICAL }
  private var mode = Mode.COMPACT
  private var right = false
  private var inputAxis = Axis.NONE
  private var dragStartRawX = 0f
  private var dragStartRawY = 0f
  private var dragStartY = 0
  private var ear: View? = null
  private var header: LinearLayout? = null
  private var signal: View? = null
  private var controls: LinearLayout? = null
  private var extraButtons = emptyList<TextView>()
  private var displayed: JSONObject? = null
  private var tint = Color.YELLOW

  private val ticker = object : Runnable {
    override fun run() {
      if (root == null) return
      try {
        refreshLiveText()
        handler.postDelayed(this, 1_000L)
      } catch (_: Exception) {
        hide()
      }
    }
  }

  var onHidden: (() -> Unit)? = null
  val isShown: Boolean get() = root != null

  fun show(context: Context, value: JSONObject) {
    try {
      val appContext = context.applicationContext
      val windowManager = appContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
      payload = value

      if (root == null) {
        manager = windowManager
        val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
        mode = Mode.entries.firstOrNull { it.name.equals(preferences.getString("mode", null), true) } ?: Mode.COMPACT
        right = preferences.getString("side", null)?.let { it == "right" } ?: preferences.getBoolean(KEY_RIGHT, false)
        val windowType = if (Build.VERSION.SDK_INT >= 26) {
          WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
          @Suppress("DEPRECATION")
          WindowManager.LayoutParams.TYPE_PHONE
        }
        val layout = WindowManager.LayoutParams(
          WindowManager.LayoutParams.WRAP_CONTENT,
          WindowManager.LayoutParams.WRAP_CONTENT,
          windowType,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
            or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
          PixelFormat.TRANSLUCENT,
        ).apply {
          gravity = Gravity.TOP or Gravity.LEFT
          if (Build.VERSION.SDK_INT >= 30) setFitInsetsTypes(0)
          y = preferences.getInt(KEY_Y, appContext.resources.displayMetrics.heightPixels / 3)
        }
        val view = LinearLayout(appContext).apply {
          orientation = LinearLayout.VERTICAL
          isClickable = true
        }
        params = layout
        root = view
        buildContent(appContext)
        applyMode(appContext, update = false)
        windowManager.addView(view, layout)
        handler.post(ticker)
      }

      refreshLiveText()
    } catch (_: Exception) {
      hide()
    }
  }

  fun hide() {
    handler.removeCallbacks(ticker)
    val currentRoot = root
    try {
      if (currentRoot != null) manager?.removeView(currentRoot)
    } catch (_: Exception) {
      // System permission revocation and window-token changes are recoverable.
    } finally {
      root = null
      params = null
      manager = null
      payload = null
      chipView = null
      titleView = null
      subtitleView = null
      progressView = null
      ear = null
      header = null
      signal = null
      controls = null
      extraButtons = emptyList()
      displayed = null
      if (currentRoot != null) onHidden?.invoke()
    }
  }

  private fun buildContent(context: Context) {
    val rootView = root ?: return
    val touch = View.OnTouchListener { view, event ->
      try { onHeaderTouch(context, view, event) } catch (_: Exception) { hide(); true }
    }
    ear = object : View(context) {
      private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
      private val outline = Path()
      override fun onDraw(canvas: Canvas) {
        canvas.save()
        if (FloatingCapsuleOverlay.right) { canvas.translate(width.toFloat(), 0f); canvas.scale(-1f, 1f) }
        val w = width.toFloat()
        val h = height.toFloat()
        val cut = dp(context, 5).toFloat()
        outline.reset()
        outline.moveTo(0f, 0f)
        outline.lineTo(w - cut, 0f)
        outline.lineTo(w, cut)
        outline.lineTo(w, h - cut)
        outline.lineTo(w - cut, h)
        outline.lineTo(0f, h)
        outline.close()
        paint.color = Color.argb(218, 20, 21, 23)
        canvas.drawPath(outline, paint)
        paint.color = tint
        canvas.drawRect(0f, cut, 3f, h - cut, paint)
        canvas.restore()
      }
    }.apply {
      contentDescription = "拉出日程胶囊"
      setOnClickListener { changeMode(context, Mode.COMPACT) }
      setOnTouchListener(touch)
    }
    rootView.addView(ear, LinearLayout.LayoutParams(-1, dp(context, 56)))
    val headerView = LinearLayout(context).apply {
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(context, 11), dp(context, 8), dp(context, 12), dp(context, 8))
      setOnClickListener {
        changeMode(context, if (mode == Mode.COMPACT) Mode.EXPANDED else Mode.COMPACT)
      }
      setOnTouchListener(touch)
    }
    header = headerView
    signal = View(context).apply { setBackgroundColor(tint) }
    headerView.addView(signal, LinearLayout.LayoutParams(dp(context, 4), dp(context, 31)))
    titleView = TextView(context).apply {
      setTextColor(Color.WHITE)
      textSize = 12f
      maxLines = 1
      ellipsize = android.text.TextUtils.TruncateAt.END
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      setPadding(dp(context, 9), 0, dp(context, 6), 0)
    }
    headerView.addView(titleView, LinearLayout.LayoutParams(0, -2, 1f))
    chipView = TextView(context).apply {
      setTextColor(tint)
      textSize = 11f
      typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
      maxLines = 1
    }
    headerView.addView(chipView)
    rootView.addView(headerView)
    subtitleView = TextView(context).apply {
      setTextColor(Color.rgb(190, 195, 201))
      textSize = 11f
      maxLines = 2
      setPadding(dp(context, 15), 0, dp(context, 15), dp(context, 8))
    }
    rootView.addView(subtitleView)
    progressView = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
      max = 100
      progressBackgroundTintList = android.content.res.ColorStateList.valueOf(Color.rgb(58, 61, 69))
    }
    rootView.addView(progressView, LinearLayout.LayoutParams(-1, dp(context, 3)).apply {
      setMargins(dp(context, 15), 0, dp(context, 15), dp(context, 9))
    })
    val controlRow = LinearLayout(context).apply {
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(context, 10), 0, dp(context, 10), dp(context, 9))
    }
    controls = controlRow
    addCapsuleButton(context, controlRow, "打开应用") {
      displayed?.let { sendAction(context, "open", it.optString("targetPage"), it.optString("eventId")) }
    }
    extraButtons = (0..1).map { index ->
      addCapsuleButton(context, controlRow, "") {
        displayed?.optJSONArray("actions")?.optJSONObject(index)?.let {
          val action = it.optString("action")
          if (action.isNotBlank() && action != "hide") sendAction(context, action, it.optString("targetPage"), it.optString("eventId"))
        }
      }
    }
    addCapsuleButton(context, controlRow, "贴边收起") { changeMode(context, Mode.DOCKED) }
    rootView.addView(controlRow)
    refreshLiveText()
  }

  private fun addCapsuleButton(context: Context, parent: LinearLayout, label: String, action: () -> Unit): TextView {
    val button = TextView(context).apply {
      setTextColor(Color.WHITE)
      textSize = 10f
      gravity = Gravity.CENTER
      setPadding(dp(context, 8), dp(context, 7), dp(context, 8), dp(context, 7))
      background = GradientDrawable().apply {
        setColor(Color.rgb(39, 42, 47))
        cornerRadius = dp(context, 8).toFloat()
        setStroke(dp(context, 1), Color.rgb(67, 71, 78))
      }
      text = label
      setOnClickListener {
        try {
          action()
        } catch (_: Exception) {
          hide()
        }
      }
    }
    val layout = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    if (parent.childCount > 0) layout.marginStart = dp(context, 5)
    parent.addView(button, layout)
    return button
  }

  private fun onHeaderTouch(context: Context, view: View, event: MotionEvent): Boolean {
    val layout = params ?: return false
    val slop = ViewConfiguration.get(context).scaledTouchSlop
    val dx = (event.rawX - dragStartRawX).toInt()
    val dy = (event.rawY - dragStartRawY).toInt()
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        dragStartRawX = event.rawX
        dragStartRawY = event.rawY
        dragStartY = layout.y
        inputAxis = Axis.NONE
      }
      MotionEvent.ACTION_MOVE -> {
        if (inputAxis == Axis.NONE && maxOf(abs(dx), abs(dy)) > slop) {
          inputAxis = if (abs(dx) > abs(dy)) Axis.HORIZONTAL else Axis.VERTICAL
        }
        if (inputAxis == Axis.VERTICAL) {
          layout.y = dragStartY + dy
          positionWindow(context)
        } else if (inputAxis == Axis.HORIZONTAL) positionWindow(context, dx)
      }
      MotionEvent.ACTION_CANCEL -> {
        layout.y = dragStartY
        positionWindow(context)
      }
      MotionEvent.ACTION_UP -> {
        if (inputAxis == Axis.NONE && maxOf(abs(dx), abs(dy)) <= slop) {
          view.performClick()
        } else {
          val inward = if (right) -dx else dx
          val threshold = maxOf(slop * 2, dp(context, 20))
          val next = when {
            inputAxis != Axis.HORIZONTAL -> mode
            mode == Mode.DOCKED && inward >= threshold -> Mode.COMPACT
            mode == Mode.COMPACT && inward <= -threshold -> Mode.DOCKED
            else -> mode
          }
          val bounds = safeBounds(context)
          if (next == mode && mode != Mode.DOCKED && inputAxis == Axis.HORIZONTAL && inward >= threshold) {
            right = if (right) layout.x > bounds.left + dp(context, 24)
              else layout.x + layout.width >= bounds.right - dp(context, 24)
          }
          changeMode(context, next)
        }
      }
    }
    return true
  }

  private fun changeMode(context: Context, next: Mode) {
    mode = next
    applyMode(context)
    context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit()
      .putString("mode", mode.name.lowercase())
      .putString("side", if (right) "right" else "left")
      .putInt(KEY_Y, params?.y ?: 0)
      .apply()
  }

  private fun applyMode(context: Context, update: Boolean = true) {
    val docked = mode == Mode.DOCKED
    root?.background = if (docked) null else capsuleBackground()
    ear?.visibility = if (docked) View.VISIBLE else View.GONE
    ear?.invalidate()
    header?.visibility = if (docked) View.GONE else View.VISIBLE
    for (detail in listOf(subtitleView, progressView, controls)) {
      detail?.visibility = if (mode == Mode.EXPANDED) View.VISIBLE else View.GONE
    }
    positionWindow(context, update = update)
  }

  private fun safeBounds(context: Context): Rect {
    val windowManager = manager
    if (Build.VERSION.SDK_INT >= 30 && windowManager != null) {
      val metrics = windowManager.currentWindowMetrics
      val insets = metrics.windowInsets.getInsetsIgnoringVisibility(
        WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
      )
      return Rect(metrics.bounds.left + insets.left, metrics.bounds.top + insets.top,
        metrics.bounds.right - insets.right, metrics.bounds.bottom - insets.bottom)
    }
    val display = android.util.DisplayMetrics()
    @Suppress("DEPRECATION")
    windowManager?.defaultDisplay?.getRealMetrics(display)
    return Rect(0, dp(context, 24), display.widthPixels, display.heightPixels - dp(context, 24))
  }

  private fun positionWindow(context: Context, previewDx: Int = 0, update: Boolean = true) {
    val layout = params ?: return
    val view = root ?: return
    val bounds = safeBounds(context)
    val width = dp(context, mode.widthDp).coerceAtMost(bounds.width().coerceAtLeast(1))
    view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
    val rightX = (bounds.right - width).coerceAtLeast(bounds.left)
    layout.width = width
    layout.x = ((if (right) rightX else bounds.left) + previewDx).coerceIn(bounds.left, rightX)
    layout.y = layout.y.coerceIn(bounds.top, (bounds.bottom - view.measuredHeight).coerceAtLeast(bounds.top))
    if (update) manager?.updateViewLayout(view, layout)
  }

  private fun refreshLiveText() {
    val source = payload ?: return
    val current = LiveScheduleService.renderAt(source, System.currentTimeMillis())
    if (current == null || current.optString("phase") == "quiet") return
    displayed = current
    val color = signalColor(current)
    if (tint != color) {
      tint = color
      ear?.invalidate()
      signal?.setBackgroundColor(color)
      chipView?.setTextColor(color)
      progressView?.progressTintList = android.content.res.ColorStateList.valueOf(color)
    }
    updateText(chipView, current.optString("shortChip"))
    updateText(titleView, current.optString("title"))
    updateText(subtitleView, current.optString("subtitle"))
    progressView?.progress = current.optInt("progressPct", 0).coerceIn(0, 100)
    val actions = current.optJSONArray("actions")
    extraButtons.forEachIndexed { index, button ->
      val action = actions?.optJSONObject(index)
      val label = action?.optString("label").orEmpty()
      updateText(button, label)
      val visibility = if (label.isNotBlank() && action?.optString("action") != "hide") View.VISIBLE else View.GONE
      if (button.visibility != visibility) button.visibility = visibility
    }
  }

  private fun updateText(view: TextView?, text: String) {
    if (view != null && view.text.toString() != text) view.text = text
  }

  private fun sendAction(context: Context, action: String, targetPage: String?, eventId: String?) {
    if (action == "hide") {
      sendLiveCommand(context, liveCommand(context, ACTION_STOP))
      return
    }
    try {
      val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        .putExtra(LiveScheduleActionReceiver.EXTRA_ACTION, action)
      if (!targetPage.isNullOrBlank()) intent.putExtra(LiveScheduleActionReceiver.EXTRA_TARGET_PAGE, targetPage)
      if (!eventId.isNullOrBlank()) intent.putExtra(LiveScheduleActionReceiver.EXTRA_EVENT_ID, eventId)
      changeMode(context, Mode.COMPACT)
      context.startActivity(intent)
    } catch (_: Exception) {
      context.sendBroadcast(Intent(context, LiveScheduleActionReceiver::class.java)
        .setPackage(context.packageName)
        .putExtra(LiveScheduleActionReceiver.EXTRA_ACTION, action)
        .putExtra(LiveScheduleActionReceiver.EXTRA_TARGET_PAGE, targetPage)
        .putExtra(LiveScheduleActionReceiver.EXTRA_EVENT_ID, eventId))
    }
  }

  private fun signalColor(current: JSONObject): Int {
    if (current.optString("shortChip").startsWith("超时")) return Color.rgb(240, 180, 41)
    return when (current.optString("phase")) {
      "class" -> Color.rgb(91, 212, 170)
      "window", "lunch" -> Color.rgb(160, 166, 176)
      else -> Color.rgb(255, 250, 0)
    }
  }

  private fun capsuleBackground(): GradientDrawable = GradientDrawable().apply {
    setColor(Color.rgb(20, 21, 23))
    cornerRadius = 24f
    setStroke(1, Color.rgb(58, 61, 69))
  }

  private fun dp(context: Context, value: Int): Int = (value * context.resources.displayMetrics.density).toInt()
}
