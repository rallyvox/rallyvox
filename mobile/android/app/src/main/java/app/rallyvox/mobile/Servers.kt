package app.rallyvox.mobile

import android.content.Context
import android.net.Uri

// 社区地址:最近连接(最新在前,最多 10 个)与当前社区(下次启动自动进入),存在 SharedPreferences
object Servers {
    private const val MAX = 10

    private fun prefs(context: Context) = context.getSharedPreferences("servers", Context.MODE_PRIVATE)

    // 输入框里的地址:没写协议补 https://;只接受带主机名的 http / https。保留路径(社区短路径 /g/<前缀>),去掉 #片段
    fun normalize(input: String): String? {
        val text = input.trim()
        if (text.isEmpty()) return null
        val uri = Uri.parse(if (text.contains("://")) text else "https://$text")
        if (uri.scheme?.lowercase() !in setOf("http", "https") || uri.host.isNullOrEmpty()) return null
        return uri.buildUpon().fragment(null).build().toString()
    }

    // 协议 + 主机 + 非默认端口,全小写;用于比对网页、麦克风请求与桥接调用是不是来自当前社区
    fun origin(url: String?): String? {
        val uri = Uri.parse(url ?: return null)
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase() ?: return null
        val port = uri.port.takeUnless { it == -1 || (scheme == "https" && it == 443) || (scheme == "http" && it == 80) }
        return "$scheme://$host" + (port?.let { ":$it" } ?: "")
    }

    fun recent(context: Context): List<String> =
        prefs(context).getString("recent", "")!!.split('\n').filter(String::isNotEmpty)

    fun current(context: Context): String? = prefs(context).getString("current", null)

    fun remember(context: Context, url: String) {
        val list = (listOf(url) + recent(context).filter { it != url }).take(MAX)
        prefs(context).edit().putString("recent", list.joinToString("\n")).putString("current", url).apply()
    }

    fun remove(context: Context, url: String) {
        val editor = prefs(context).edit().putString("recent", recent(context).filter { it != url }.joinToString("\n"))
        if (current(context) == url) editor.remove("current")
        editor.apply()
    }
}
