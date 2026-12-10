package app.rallyvox.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible

// 主界面:整页 WebView 加载用户连接的社区,界面全部复用网页端(手机版 375px 布局)
class MainActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_URL = "url"

        // 认证跳转保留在 WebView 内(登录完回跳社区);其他站外链接交给系统浏览器
        private val authHosts = setOf("login.eveonline.com")
    }

    private lateinit var webView: WebView
    private lateinit var loading: View
    private lateinit var loadingHost: TextView
    private lateinit var loadingSpinner: View
    private lateinit var loadingStatus: TextView
    private lateinit var loadingActions: View
    private lateinit var url: String
    private var origin: String? = null
    private var pageFailed = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        applySystemInsets(this, findViewById(R.id.root))
        webView = findViewById(R.id.webview)
        loading = findViewById(R.id.loading)
        loadingHost = findViewById(R.id.loading_host)
        loadingSpinner = findViewById(R.id.loading_spinner)
        loadingStatus = findViewById(R.id.loading_status)
        loadingActions = findViewById(R.id.loading_actions)
        findViewById<Button>(R.id.btn_retry).setOnClickListener { load(url) }
        findViewById<Button>(R.id.btn_switch_server).setOnClickListener { openServerList() }
        // 统一深浅底色,避免 WebView 首帧渲染前闪纯白
        webView.setBackgroundColor(getColor(R.color.bg))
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
            override fun handleOnBackPressed() = if (!pageFailed && webView.canGoBack()) webView.goBack() else openServerList()
        })
        val initial = intent.getStringExtra(EXTRA_URL) ?: Servers.current(this)
        if (initial == null) {
            openServerList()
            finish()
            return
        }
        load(initial)
    }

    // 通知或最近服务器仍保留当前页面；集合链接每次点击都交给网页定位频道。
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val next = intent.getStringExtra(EXTRA_URL) ?: return
        val roomLink = next.substringAfter('#', "").split('&').any { it.startsWith("c=") }
        if (next != url || roomLink) load(next)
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
        showLoading(next)
        webView.loadUrl(next)
    }

    private fun showLoading(target: String) {
        pageFailed = false
        loading.animate().cancel()
        loading.alpha = 1f
        loading.isVisible = true
        loadingHost.text = Uri.parse(target).host ?: target
        loadingSpinner.isVisible = true
        loadingStatus.setText(R.string.connecting)
        loadingActions.isVisible = false
    }

    private fun hideLoading() {
        if (pageFailed || !loading.isVisible) return
        loading.animate().alpha(0f).setDuration(180).withEndAction { loading.isVisible = false }.start()
    }

    // 社区页面等网页报告 onAppReady(首次状态处理完)再淡出加载页,免得先闪出半截界面;旧版服务器不会报告,4 秒兜底
    private val readyFallback = Runnable { hideLoading() }

    fun onAppReady() {
        loading.removeCallbacks(readyFallback)
        hideLoading()
    }

    private fun showLoadError() {
        pageFailed = true
        loading.animate().cancel()
        loading.alpha = 1f
        loading.isVisible = true
        loadingSpinner.isVisible = false
        loadingStatus.setText(R.string.connect_failed)
        loadingActions.isVisible = true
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
        if (Manifest.permission.RECORD_AUDIO in wanted) permissionPrefs().edit().putBoolean("micAsked", true).apply()
        // 已有一次申请在等用户选:排在它后面,不重复弹窗
        val previous = afterPermissions
        afterPermissions = { previous?.invoke(); done() }
        if (previous == null) permissionLauncher.launch(wanted.toTypedArray())
    }

    // 网页报告进入 / 更新语音:有麦克风权限才启动前台保活(没有就先申请,拒绝则只在前台时能用)
    fun enterVoice(guild: String, room: String, muted: Boolean) =
        withVoicePermissions { VoiceForegroundService.update(this, guild, room, muted) }

    private fun permissionPrefs() = getSharedPreferences("permissions", MODE_PRIVATE)

    // 网页「无法访问麦克风」引导里的按钮:系统还会弹授权框就直接申请;问过且已被永久拒绝(不再弹框)就打开本应用的系统权限详情页
    fun requestMicPermission() {
        if (granted(Manifest.permission.RECORD_AUDIO)) return
        if (permissionPrefs().getBoolean("micAsked", false) && !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        } else withVoicePermissions {}
    }

    // ===== 选图(聊天发图的 <input type="file">)=====
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileCallback = null
    }

    private val chrome = object : WebChromeClient() {
        // 只给当前社区页面放行麦克风,且先拿到系统 RECORD_AUDIO 权限;其他来源或其他资源一律拒绝。
        // 已有系统权限就直接放行(不再等通知 / 蓝牙这些可选权限的弹窗);被拒时由网页的「无法访问麦克风」引导接手
        override fun onPermissionRequest(request: PermissionRequest) {
            if (Servers.origin(request.origin.toString()) != origin || !request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                return request.deny()
            }
            if (granted(Manifest.permission.RECORD_AUDIO)) return request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            withVoicePermissions {
                if (granted(Manifest.permission.RECORD_AUDIO)) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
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
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            VoiceForegroundService.stop(this@MainActivity)
        }

        // 社区页面加载完后等网页报告 onAppReady 再淡出原生加载页(4 秒兜底);站外页面(SSO 登录等)不会报告,加载完即淡出
        override fun onPageFinished(view: WebView, url: String) {
            if (Servers.origin(url) != origin) return hideLoading()
            loading.removeCallbacks(readyFallback)
            loading.postDelayed(readyFallback, 4000)
        }

        // 主框架连接失败:盖住系统默认白底报错页,给用户重试与切换服务器按钮
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) showLoadError()
        }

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
