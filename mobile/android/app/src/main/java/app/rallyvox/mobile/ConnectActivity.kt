package app.rallyvox.mobile

import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.textclassifier.TextClassifier
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible
import androidx.core.widget.doAfterTextChanged
import kotlin.concurrent.thread

// 服务器连接页:输入社区地址(连前预检)、剪贴板链接一键填入、rallyvox:// 唤起、最近连接(点击直连 / 删除)、电池优化引导
class ConnectActivity : AppCompatActivity() {
    companion object {
        // 从主界面「切换服务器」打开时带上:停在列表,不自动进入上次的社区
        const val EXTRA_LIST = "list"
    }

    private lateinit var input: EditText
    private lateinit var connect: Button
    private lateinit var status: TextView
    private lateinit var clip: TextView
    private var checking = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 唤起链接先回连接页(见 openLink);否则有上次的社区就直接进入
        val link = Servers.deepLink(intent.data)
        val last = Servers.current(this)
        if (savedInstanceState == null && link == null && last != null && !intent.getBooleanExtra(EXTRA_LIST, false)) return open(last)
        setContentView(R.layout.activity_connect)
        applySystemInsets(this, findViewById(R.id.root))
        input = findViewById(R.id.server)
        connect = findViewById(R.id.connect)
        status = findViewById(R.id.status)
        clip = findViewById(R.id.clip)
        // 地址为空时「连接」不可点
        input.doAfterTextChanged {
            connect.isEnabled = !checking && !it.isNullOrBlank()
            if (!checking) status.isVisible = false
        }
        connect.setOnClickListener { submit() }
        input.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_GO && connect.isEnabled) submit()
            action == EditorInfo.IME_ACTION_GO
        }
        clip.setOnClickListener {
            input.setText(getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.toString()?.trim())
            input.setSelection(input.length())
            clip.isVisible = false
        }
        findViewById<Button>(R.id.battery_action).setOnClickListener { Battery.request(this) }
        if (link != null) openLink(link)
    }

    // 停在连接页时又点了唤起链接
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        Servers.deepLink(intent.data)?.let(::openLink)
    }

    // 从系统电池设置回来时刷新:已豁免就收起引导卡片
    override fun onResume() {
        super.onResume()
        renderRecent()
        findViewById<View>(R.id.battery).isVisible = !Battery.ignoring(this)
    }

    // 回到这页(窗口拿到焦点后才读得到剪贴板)时看看剪贴板
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) checkClipboard()
    }

    // 地址栏为空且剪贴板里像是 https 链接:在输入框下方给一键填入,不自动填。Android 12+ 只看系统对剪贴板内容的分类,
    // 点了才读取(不会每次回到这页都弹「已读取剪贴板」);更早的系统直接读文本判断
    private fun checkClipboard() {
        clip.isVisible = false
        if (checking || input.text.isNotBlank()) return
        val clipboard = getSystemService(ClipboardManager::class.java)
        val description = clipboard.primaryClipDescription ?: return
        clip.isVisible = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            description.classificationStatus == ClipDescription.CLASSIFICATION_COMPLETE && description.getConfidenceScore(TextClassifier.TYPE_URL) >= 0.5f
        } else {
            clipboard.primaryClip?.getItemAt(0)?.text?.toString()?.trim()?.let { it.startsWith("https://", true) && it.none(Char::isWhitespace) } == true
        }
    }

    // 唤起链接:还没有保存的社区、或与它同源时填好直接预检;要换到另一台服务器时只填好并说明从哪换到哪,等用户自己点「连接」(防钓鱼)
    private fun openLink(url: String) {
        input.setText(url)
        val current = Servers.current(this)
        if (current == null || Servers.origin(current) == Servers.origin(url)) return submit()
        status.text = getString(R.string.switch_confirm, Uri.parse(current).authority, Uri.parse(url).authority)
        status.setTextColor(getColor(R.color.text))
        status.isVisible = true
    }

    // 预检通过才记下并进入;没通过留在本页说明原因(连不上、不是 RallyVox 服务、证书有问题)
    private fun submit() {
        val url = Servers.normalize(input.text.toString()) ?: return showStatus(R.string.invalid_url, true)
        checking = true
        connect.isEnabled = false
        clip.isVisible = false
        showStatus(R.string.checking, false)
        thread {
            val failure = Servers.probe(url)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                checking = false
                if (failure == null) return@runOnUiThread open(url)
                showStatus(failure, true)
                connect.isEnabled = input.text.isNotBlank()
            }
        }
    }

    private fun showStatus(text: Int, error: Boolean) {
        status.setText(text)
        status.setTextColor(getColor(if (error) R.color.danger else R.color.muted))
        status.isVisible = true
    }

    // 最近连接只记不带 #片段的地址;首次打开用完整地址(保留邀请码)
    private fun open(url: String) {
        Servers.remember(this, Servers.entry(url))
        startActivity(Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_URL, url))
        finish()
    }

    private fun renderRecent() {
        val list = findViewById<LinearLayout>(R.id.recent)
        list.removeAllViews()
        val servers = Servers.recent(this)
        if (servers.isEmpty()) list.addView(row(getString(R.string.recent_empty), null))
        for (url in servers) list.addView(row(url, url))
    }

    // 一行:地址(过长时中间省略)+ 删除;url 为空时是「还没有连接过」的占位行
    private fun row(text: String, url: String?): View {
        val pad = (12 * resources.displayMetrics.density).toInt()
        val label = TextView(this).apply {
            this.text = text
            setTextColor(getColor(if (url == null) R.color.muted else R.color.text))
            textSize = 14f
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.MIDDLE
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = pad * 4
            setPadding(pad + pad / 3, 0, pad / 3, 0)
            addView(label)
        }
        if (url == null) return row
        val ripple = TypedValue().also { theme.resolveAttribute(android.R.attr.selectableItemBackground, it, true) }
        row.setBackgroundResource(ripple.resourceId)
        row.setOnClickListener { open(url) }
        row.addView(Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            this.text = getString(R.string.remove)
            setTextColor(getColor(R.color.muted))
            setOnClickListener {
                Servers.remove(this@ConnectActivity, url)
                renderRecent()
            }
        })
        return row
    }
}
