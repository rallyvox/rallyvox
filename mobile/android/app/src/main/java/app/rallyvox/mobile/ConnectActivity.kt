package app.rallyvox.mobile

import android.content.Intent
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible

// 服务器连接页:输入社区地址、最近连接(点击直连 / 删除)、电池优化引导
class ConnectActivity : AppCompatActivity() {
    companion object {
        // 从主界面「切换服务器」打开时带上:停在列表,不自动进入上次的社区
        const val EXTRA_LIST = "list"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val last = Servers.current(this)
        if (savedInstanceState == null && last != null && !intent.getBooleanExtra(EXTRA_LIST, false)) return open(last)
        setContentView(R.layout.activity_connect)
        applySystemInsets(this, findViewById(R.id.root))
        val input = findViewById<EditText>(R.id.server)
        findViewById<Button>(R.id.connect).setOnClickListener { submit(input) }
        input.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_GO) submit(input)
            action == EditorInfo.IME_ACTION_GO
        }
        findViewById<Button>(R.id.battery_action).setOnClickListener { Battery.request(this) }
    }

    // 从系统电池设置回来时刷新:已豁免就收起引导卡片
    override fun onResume() {
        super.onResume()
        renderRecent()
        findViewById<View>(R.id.battery).isVisible = !Battery.ignoring(this)
    }

    private fun submit(input: EditText) {
        val url = Servers.normalize(input.text.toString())
        if (url == null) input.error = getString(R.string.invalid_url) else open(url)
    }

    private fun open(url: String) {
        Servers.remember(this, url)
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
