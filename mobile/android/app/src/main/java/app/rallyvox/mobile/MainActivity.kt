package app.rallyvox.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

// 主界面:整页 WebView 加载用户连接的社区,界面全部复用网页端(手机版 375px 布局)
class MainActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_URL = "url"

        // 认证跳转保留在 WebView 内(登录完回跳社区);其他站外链接交给系统浏览器
        private val authHosts = setOf("login.eveonline.com")
    }

    private lateinit var webView: WebView
    private lateinit var url: String
    private var origin: String? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        webView = WebView(this)
        val root = FrameLayout(this).apply { addView(webView) }
        setContentView(root)
        applySystemInsets(this, root)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
        }
        CookieManager.getInstance().setAcceptCookie(true)
        webView.addJavascriptInterface(RallyVoxBridge(this), "RallyVoxMobile")
        webView.webViewClient = client
        webView.webChromeClient = chrome
        VoiceForegroundService.onAction = { action ->
            if (onCommunity()) webView.evaluateJavascript("window.__rallyvoxMobileAction?.('$action')", null)
        }
        // 返回键:网页有历史就后退,没有就回服务器列表
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = if (webView.canGoBack()) webView.goBack() else openServerList()
        })
        val initial = intent.getStringExtra(EXTRA_URL) ?: Servers.current(this)
        if (initial == null) {
            openServerList()
            finish()
            return
        }
        load(initial)
    }

    // 从服务器列表选了另一个社区:离开当前语音,换地址;点通知回来(不带地址)或选的是同一个社区则原样保留
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val next = intent.getStringExtra(EXTRA_URL) ?: return
        if (next != url) load(next)
    }

    // 登录态(Cookie)及时落盘,进程被杀也不用重新登录
    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        VoiceForegroundService.onAction = null
        VoiceForegroundService.stop(this)
        webView.destroy()
        super.onDestroy()
    }

    private fun load(next: String) {
        url = next
        origin = Servers.origin(next)
        webView.loadUrl(next)
    }

    // 当前主框架页面是不是用户连接的社区
    fun onCommunity(): Boolean = origin != null && Servers.origin(webView.url) == origin

    fun openServerList() {
        startActivity(Intent(this, ConnectActivity::class.java).putExtra(ConnectActivity.EXTRA_LIST, true))
    }

    // ===== 运行时权限(按系统版本):麦克风必需;Android 13+ 通知、Android 12+ 蓝牙连接只在本次启动首次进语音 / 开麦时问一次 =====
    private var afterPermissions: (() -> Unit)? = null
    private var askedOptional = false
    private val permissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val done = afterPermissions
        afterPermissions = null
        done?.invoke()
    }

    private fun granted(permission: String) = ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun withVoicePermissions(done: () -> Unit) {
        val wanted = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (!askedOptional && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
            if (!askedOptional && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) add(Manifest.permission.BLUETOOTH_CONNECT)
        }.filterNot { granted(it) }
        askedOptional = true
        if (wanted.isEmpty()) return done()
        // 已有一次申请在等用户选:排在它后面,不重复弹窗
        val previous = afterPermissions
        afterPermissions = { previous?.invoke(); done() }
        if (previous == null) permissionLauncher.launch(wanted.toTypedArray())
    }

    // 网页报告进入 / 更新语音:有麦克风权限才启动前台保活(没有就先申请,拒绝则只在前台时能用)
    fun enterVoice(guild: String, room: String, muted: Boolean) =
        withVoicePermissions { VoiceForegroundService.update(this, guild, room, muted) }

    // ===== 选图(聊天发图的 <input type="file">)=====
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileCallback = null
    }

    private val chrome = object : WebChromeClient() {
        // 只给当前社区页面放行麦克风,且先拿到系统 RECORD_AUDIO 权限;其他来源或其他资源一律拒绝
        override fun onPermissionRequest(request: PermissionRequest) {
            if (Servers.origin(request.origin.toString()) != origin || !request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                return request.deny()
            }
            withVoicePermissions {
                if (granted(Manifest.permission.RECORD_AUDIO)) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    request.deny()
                    Toast.makeText(this@MainActivity, R.string.mic_denied, Toast.LENGTH_SHORT).show()
                }
            }
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            // 系统没有可用的文件选择器时取消本次选择,网页照常
            if (runCatching { fileLauncher.launch(params.createIntent()) }.isFailure) {
                callback.onReceiveValue(null)
                fileCallback = null
            }
            return true
        }
    }

    private val client = object : WebViewClient() {
        // 页面重新加载或跳走:原页面里的语音已随之结束,通知与保活一并收起
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = VoiceForegroundService.stop(this@MainActivity)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val target = request.url
            val web = target.scheme == "http" || target.scheme == "https"
            if (web && (Servers.origin(target.toString()) == origin || target.host in authHosts || request.isRedirect)) return false
            // 站外链接、mailto: 等交给系统;没有能打开的应用就什么也不做
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, target)) }
            return true
        }
    }
}
