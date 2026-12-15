package expo.modules.lanpinnedfetch

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.URL
import java.util.concurrent.Executors

private const val SLOTGRID_ORIGIN = "https://slotgrid.invalid"
private const val SLOTGRID_ENTRY = "$SLOTGRID_ORIGIN/slotgrid/"
private const val SLOTGRID_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; " +
    "object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; " +
    "frame-ancestors 'none'"

internal class SlotgridActivity : Activity() {
  private var webView: WebView? = null
  private var credentials: SlotgridConnection? = null
  private val requests = Executors.newFixedThreadPool(3)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.statusBarColor = Color.rgb(21, 22, 24)
    window.navigationBarColor = Color.rgb(21, 22, 24)

    credentials = intent.getStringExtra(EXTRA_CREDENTIALS)?.let(SlotgridConnection::parse)
    val view = WebView(this)
    webView = view
    view.setBackgroundColor(Color.rgb(21, 22, 24))
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      allowFileAccessFromFileURLs = false
      allowUniversalAccessFromFileURLs = false
      javaScriptCanOpenWindowsAutomatically = false
      setSupportMultipleWindows(false)
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      cacheMode = WebSettings.LOAD_NO_CACHE
      blockNetworkLoads = false
    }
    view.addJavascriptInterface(Bridge(), "SlotgridNative")
    view.webChromeClient = object : WebChromeClient() {
      override fun onCreateWindow(
        view: WebView?,
        isDialog: Boolean,
        isUserGesture: Boolean,
        resultMsg: android.os.Message?,
      ): Boolean = false
    }
    view.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest): Boolean {
        return !request.isForMainFrame || request.url.toString() != SLOTGRID_ENTRY
      }

      override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest): WebResourceResponse {
        val uri = request.url
        if (request.method != "GET" || uri.scheme != "https" || uri.host != "slotgrid.invalid"
          || uri.port != -1 || uri.userInfo != null || uri.query != null || uri.fragment != null
        ) {
          return response(403, "Forbidden", "text/plain", "Blocked")
        }
        return interceptAsset(uri.path.orEmpty())
      }
    }
    setContentView(view, ViewGroup.LayoutParams(-1, -1))
    val source = assets.open("slotgrid/index.html").bufferedReader(Charsets.UTF_8).use { it.readText() }
    require(source.contains("<head>", ignoreCase = true)) { "SLOTGRID 页面缺少 head 元素。" }
    val secured = source.replaceFirst(
      Regex("<head>", RegexOption.IGNORE_CASE),
      "<head><meta http-equiv=\"Content-Security-Policy\" content=\"$SLOTGRID_CSP\">",
    )
    view.loadDataWithBaseURL(SLOTGRID_ENTRY, secured, "text/html", "UTF-8", null)
  }

  private fun interceptAsset(requestPath: String): WebResourceResponse {
    val relativePath = when {
      requestPath.startsWith("/slotgrid/") -> requestPath.removePrefix("/slotgrid/")
      requestPath == "/slotgrid" -> "index.html"
      requestPath.startsWith("/assets/") -> requestPath.removePrefix("/")
      else -> return response(404, "Not Found", "text/plain", "Not found")
    }
    if (relativePath.isBlank() || relativePath.startsWith("/") || relativePath.contains('\\')
      || relativePath.split('/').any { it == ".." || it == "." }
    ) {
      return response(404, "Not Found", "text/plain", "Not found")
    }
    return try {
      val bytes = assets.open("slotgrid/$relativePath").use { it.readBytes() }
      response(200, "OK", mimeType(relativePath), bytes)
    } catch (_: java.io.IOException) {
      response(404, "Not Found", "text/plain", "Not found")
    }
  }

  private fun response(status: Int, reason: String, mime: String, body: String, encoding: String = "utf-8") =
    response(status, reason, mime, body.toByteArray(Charsets.UTF_8), encoding)

  private fun response(status: Int, reason: String, mime: String, body: ByteArray, encoding: String? = null) =
    WebResourceResponse(mime, encoding, status, reason, mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(body))

  private fun mimeType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
    "css" -> "text/css"
    "js", "mjs" -> "application/javascript"
    "svg" -> "image/svg+xml"
    "png" -> "image/png"
    "jpg", "jpeg" -> "image/jpeg"
    "webp" -> "image/webp"
    "woff" -> "font/woff"
    "woff2" -> "font/woff2"
    "ttf" -> "font/ttf"
    "json", "map" -> "application/json"
    else -> "application/octet-stream"
  }

  private inner class Bridge {
    @JavascriptInterface
    fun request(value: String) {
      val input = JSONObject(value)
      val id = input.optLong("id", -1)
      if (id < 1 || id > 9_007_199_254_740_991L) return
      val path = input.optString("path")
      val method = input.optString("method", "GET").uppercase()
      val body = input.optString("body").takeIf { input.has("body") && !input.isNull("body") }
      requests.execute {
        val result = try {
          executeApiRequest(path, method, body).put("id", id)
        } catch (error: Exception) {
          JSONObject().put("id", id).put("status", 503)
            .put("body", JSONObject().put("detail", error.message ?: "电脑服务暂不可用。").toString())
        }
        runOnUiThread {
          if (isFinishing || isDestroyed || webView == null) return@runOnUiThread
          webView?.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('slotgrid-native-response',{detail:JSON.parse(" +
              JSONObject.quote(result.toString()) + ")}));",
            null,
          )
        }
      }
    }

    @JavascriptInterface
    fun close() {
      runOnUiThread { finish() }
    }
  }

  private fun executeApiRequest(path: String, method: String, body: String?): JSONObject {
    val target = credentials
    if (target == null) {
      return apiResult(401, JSONObject().put("detail", "需要先配对电脑后才能使用 SLOTGRID。"))
    }
    if (!isAllowedApiPath(path, method)) {
      return apiResult(403, JSONObject().put("detail", "此手机工作台不支持该请求。"))
    }
    val request = JSONObject()
      .put("url", target.baseUrl + path)
      .put("fingerprintSha256", target.fingerprint)
      .put("method", method)
      .put("headers", JSONObject()
        .put("Authorization", "Bearer ${target.token}")
        .put("Accept", "application/json"))
    if (body != null) request.put("body", body)
    val response = PinnedLanTransport.request(request)
    return apiResult(response.optInt("status", 502), JSONObject(response.optString("body", "{}")))
  }

  private fun apiResult(status: Int, body: JSONObject) =
    JSONObject().put("status", status).put("body", body.toString())

  private fun isAllowedApiPath(path: String, method: String): Boolean {
    if (!path.startsWith("/web/api/") || path.startsWith("//") || path.contains('#')) return false
    val resource = path.substringBefore('?')
    val query = path.substringAfter('?', "")
    if (query.length > 500 || query.contains('#')) return false
    if (method == "GET") {
      if (resource == "/web/api/state") return query.isEmpty()
      if (resource.matches(Regex("/web/api/operations/[A-Za-z0-9_-]{1,128}"))) return query.isEmpty()
      if (resource.matches(Regex("/web/api/trips/[A-Za-z0-9_-]{1,128}/events"))) {
        return query.matches(Regex("after_seq=[0-9]{1,18}&limit=(?:[1-9]|[1-9][0-9]|100)"))
      }
      return false
    }
    if (method != "POST" || query.isNotEmpty()) return false
    return resource == "/web/api/trips"
      || resource == "/web/api/mobility"
      || resource == "/web/api/schedule/parse"
      || resource == "/web/api/schedule/apply"
      || resource == "/web/api/logout"
      || resource.matches(Regex("/web/api/trips/[A-Za-z0-9_-]{1,128}/(?:progress|close|replan)"))
  }

  override fun onDestroy() {
    webView?.apply {
      removeJavascriptInterface("SlotgridNative")
      stopLoading()
      loadUrl("about:blank")
      destroy()
    }
    webView = null
    requests.shutdownNow()
    credentials = null
    super.onDestroy()
  }

  companion object {
    private const val EXTRA_CREDENTIALS = "slotgrid.credentials"

    fun open(context: Context, credentialsJson: String?) {
      val intent = Intent(context, SlotgridActivity::class.java)
      if (credentialsJson != null) {
        intent.putExtra(EXTRA_CREDENTIALS, SlotgridConnection.parse(credentialsJson).serialize())
      }
      context.startActivity(intent)
    }
  }
}

private data class SlotgridConnection(
  val baseUrl: String,
  val fingerprint: String,
  val token: String,
) {
  fun serialize() = JSONObject()
    .put("baseUrl", baseUrl)
    .put("fingerprintSha256", fingerprint)
    .put("token", token)
    .toString()

  companion object {
    fun parse(value: String): SlotgridConnection {
      require(value.length <= 4096) { "配对信息无效。" }
      val json = JSONObject(value)
      val address = URL(json.getString("baseUrl"))
      val host = address.host
      val octets = host.split('.').map { it.toIntOrNull() }
      require(address.protocol == "https" && octets.size == 4 && octets.all { it != null && it in 0..255 }) {
        "配对服务必须使用局域网 HTTPS 地址。"
      }
      val ip = java.net.InetAddress.getByAddress(octets.map { requireNotNull(it).toByte() }.toByteArray())
      val usbLoopback = host == "127.0.0.1" && ip.isLoopbackAddress
      require(host == ip.hostAddress && (ip.isSiteLocalAddress || usbLoopback)
        && (!ip.isLoopbackAddress || usbLoopback) && !ip.isLinkLocalAddress && !ip.isMulticastAddress) {
        "配对服务必须使用私有局域网地址。"
      }
      require(address.userInfo == null && address.port in 1..65535
        && address.path == "" && address.query == null && address.ref == null) { "配对服务地址无效。" }
      val fingerprint = json.getString("fingerprintSha256").lowercase()
      val token = json.getString("token")
      require(fingerprint.matches(Regex("[0-9a-f]{64}")) && token.length in 16..4096) {
        "配对凭据无效。"
      }
      return SlotgridConnection(address.toExternalForm().removeSuffix("/"), fingerprint, token)
    }
  }
}
