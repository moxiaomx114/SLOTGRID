package expo.modules.lanpinnedfetch

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

private const val MAX_REQUEST_BYTES = 1_048_576
private const val MAX_RESPONSE_BYTES = 5_242_880
private const val DEFAULT_TIMEOUT_MS = 15_000

class LanPinnedFetchModule : Module() {
  private fun relayNotificationAction(intent: Intent?) {
    val action = intent?.getStringExtra(LiveScheduleActionReceiver.EXTRA_ACTION) ?: return
    LiveScheduleService.handleQuickAction(action)
    LiveScheduleActionRelay.emit(action,
      intent.getStringExtra(LiveScheduleActionReceiver.EXTRA_TARGET_PAGE),
      intent.getStringExtra(LiveScheduleActionReceiver.EXTRA_EVENT_ID))
    intent.removeExtra(LiveScheduleActionReceiver.EXTRA_ACTION)
    intent.removeExtra(LiveScheduleActionReceiver.EXTRA_TARGET_PAGE)
    intent.removeExtra(LiveScheduleActionReceiver.EXTRA_EVENT_ID)
  }

  override fun definition() = ModuleDefinition {
    Name("LanPinnedFetch")
    Events("onLiveScheduleAction")

    OnCreate {
      LiveScheduleActionRelay.install { event -> sendEvent("onLiveScheduleAction", event) }
    }

    OnDestroy {
      LiveScheduleActionRelay.clear()
    }

    OnActivityEntersForeground { relayNotificationAction(appContext.currentActivity?.intent) }

    OnNewIntent { intent -> relayNotificationAction(intent) }

    AsyncFunction("request") { requestJson: String ->
      val request = JSONObject(requestJson)
      PinnedLanTransport.request(request).toString()
    }

    AsyncFunction("openSlotgrid") { credentialsJson: String? ->
      val activity = requireNotNull(appContext.currentActivity) { "请在应用前台打开时隙协议。" }
      SlotgridActivity.open(activity, credentialsJson)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("getLiveReminderCapabilitiesAsync") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      val notificationsGranted = NotificationManagerCompat.from(context).areNotificationsEnabled()
        && (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED)
      val canPostPromoted = Build.VERSION.SDK_INT >= 36
        && context.checkSelfPermission("android.permission.POST_PROMOTED_NOTIFICATIONS") == android.content.pm.PackageManager.PERMISSION_GRANTED
      mapOf(
        "notificationsGranted" to notificationsGranted,
        "canPostPromoted" to canPostPromoted,
        "overlayGranted" to Settings.canDrawOverlays(context),
        "sdkInt" to Build.VERSION.SDK_INT,
        "liveActive" to LiveScheduleService.isRunning(),
        "overlayActive" to FloatingCapsuleOverlay.isShown(),
      )
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("updateLiveScheduleAsync") { payloadJson: String ->
      LiveScheduleService.update(requireNotNull(appContext.reactContext).applicationContext, JSONObject(payloadJson))
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopLiveScheduleAsync") {
      LiveScheduleService.stop(requireNotNull(appContext.reactContext).applicationContext)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setAppForegroundAsync") { inForeground: Boolean ->
      LiveScheduleService.setAppForeground(requireNotNull(appContext.reactContext).applicationContext, inForeground)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("openOverlayPermissionSettingsAsync") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("openPromotedNotificationSettingsAsync") {
      val context = requireNotNull(appContext.reactContext).applicationContext
      val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra("android.provider.extra.APP_PACKAGE", context.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    }.runOnQueue(Queues.MAIN)
  }
}

internal object PinnedLanTransport {
  fun request(request: JSONObject): JSONObject {
    val urlText = request.optString("url")
    val url = URL(urlText)
    if (url.protocol != "https") {
      throw IllegalArgumentException("Pinned LAN requests require HTTPS")
    }
    val host = url.host
    val octets = host.split('.').map { it.toIntOrNull() }
    if (octets.size != 4 || octets.any { it == null || it !in 0..255 }) {
      throw IllegalArgumentException("The paired server must use a private LAN IP address")
    }
    val ipBytes = octets.map { requireNotNull(it).toByte() }.toByteArray()
    val address = InetAddress.getByAddress(ipBytes)
    val usbLoopback = host == "127.0.0.1" && address.isLoopbackAddress
    if (host != address.hostAddress || !(address.isSiteLocalAddress || usbLoopback) ||
      (address.isLoopbackAddress && !usbLoopback) || address.isLinkLocalAddress || address.isMulticastAddress
    ) {
      throw IllegalArgumentException("The paired server must use a private LAN IP address")
    }
    if (url.userInfo != null || url.port !in 1..65535) {
      throw IllegalArgumentException("The paired server address is invalid")
    }

    val fingerprint = request.optString("fingerprintSha256").lowercase()
    if (!fingerprint.matches(Regex("[0-9a-f]{64}"))) {
      throw IllegalArgumentException("The paired certificate fingerprint is invalid")
    }

    val method = request.optString("method", "GET").uppercase()
    if (method !in setOf("GET", "POST", "PUT", "PATCH", "DELETE")) {
      throw IllegalArgumentException("The HTTP method is not supported")
    }

    val body = request.optString("body").takeIf { request.has("body") && !request.isNull("body") }
    val bodyBytes = body?.toByteArray(Charsets.UTF_8)
    if (bodyBytes != null && bodyBytes.size > MAX_REQUEST_BYTES) {
      throw IllegalArgumentException("The request body is too large")
    }

    val timeout = request.optInt("timeoutMs", DEFAULT_TIMEOUT_MS).coerceIn(1_000, 60_000)
    val connection = (url.openConnection() as HttpsURLConnection).apply {
      connectTimeout = timeout
      readTimeout = timeout
      requestMethod = method
      instanceFollowRedirects = false
      sslSocketFactory = pinnedSocketFactory(fingerprint)
      hostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier()
      doInput = true
      if (bodyBytes != null) {
        doOutput = true
        setFixedLengthStreamingMode(bodyBytes.size)
      }
    }

    try {
      val headers = request.optJSONObject("headers") ?: JSONObject()
      val keys = headers.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        connection.setRequestProperty(key, headers.optString(key))
      }
      if (bodyBytes != null && !headers.has("Content-Type")) {
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
      }
      if (bodyBytes != null) {
        connection.outputStream.use { it.write(bodyBytes) }
      }

      val status = connection.responseCode
      val stream = if (status >= 400) connection.errorStream else connection.inputStream
      val responseBody = stream?.use { readBounded(it) } ?: ""
      return JSONObject()
        .put("status", status)
        .put("body", responseBody)
        .put("headers", JSONObject().apply {
          connection.headerFields.forEach { (name, values) ->
            if (name != null && !values.isNullOrEmpty()) put(name.lowercase(), values.joinToString(", "))
          }
        })
    } finally {
      connection.disconnect()
    }
  }

  private fun readBounded(input: java.io.InputStream): String {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8_192)
    var total = 0
    while (true) {
      val count = input.read(buffer)
      if (count < 0) break
      total += count
      if (total > MAX_RESPONSE_BYTES) {
        throw IllegalArgumentException("The server response is too large")
      }
      output.write(buffer, 0, count)
    }
    return output.toString(Charsets.UTF_8.name())
  }

  private fun pinnedSocketFactory(expectedFingerprint: String): SSLSocketFactory {
    val trustManager = object : X509TrustManager {
      override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

      override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
        throw CertificateException("Client certificates are not accepted")
      }

      override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull()
          ?: throw CertificateException("The server did not provide a certificate")
        leaf.checkValidity()
        val actualFingerprint = MessageDigest.getInstance("SHA-256")
          .digest(leaf.encoded)
          .joinToString("") { byte -> "%02x".format(byte) }
        if (actualFingerprint != expectedFingerprint) {
          throw CertificateException("The server certificate does not match the paired device")
        }
      }
    }
    val context = SSLContext.getInstance("TLS")
    context.init(null, arrayOf<TrustManager>(trustManager), null)
    return context.socketFactory
  }
}
