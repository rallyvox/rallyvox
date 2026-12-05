package app.rallyvox.mobile

import android.content.Context
import android.net.Uri
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import javax.net.ssl.SSLException

// 社区地址:最近连接(最新在前,最多 10 个)与当前社区(下次启动自动进入),存在 SharedPreferences
object Servers {
    private const val MAX = 10

    private fun prefs(context: Context) = context.getSharedPreferences("servers", Context.MODE_PRIVATE)

    // 输入框或唤起链接里的地址:没写协议补 https://;只接受 https,http 只给本机回环地址(与桌面端同一口径)。
    // 返回完整地址(保留路径、查询与 #邀请码),连接后首次打开用它
    fun normalize(input: String): String? {
        val text = input.trim()
        if (text.isEmpty()) return null
        val uri = Uri.parse(if (text.contains("://")) text else "https://$text")
        val scheme = uri.scheme?.lowercase()
        val loopback = uri.host?.lowercase() in setOf("localhost", "127.0.0.1", "[::1]", "::1")
        if (uri.host.isNullOrEmpty() || !(scheme == "https" || (scheme == "http" && loopback))) return null
        return uri.toString()
    }

    // 记进最近连接的条目:去掉 #片段(邀请码、临时访客码只用一次),保留社区短路径 /g/<前缀>
    fun entry(url: String): String = Uri.parse(url).buildUpon().fragment(null).build().toString()

    // rallyvox://open?url=<编码后的完整地址>:只认 open 这一个动作,目标须写明协议且是 https(或回环 http)
    fun deepLink(link: Uri?): String? {
        if (link == null || link.scheme != "rallyvox" || link.host != "open" || link.path !in setOf(null, "", "/")) return null
        val target = link.getQueryParameter("url") ?: return null
        return if (target.contains("://")) normalize(target) else null
    }

    // 连前预检(在后台线程调用):GET <来源>/api/state,连接与读取各 6 秒超时,回的是 RallyVox 状态(JSON 对象且带 member 字段)才算通过。
    // 通过返回 null,否则返回失败原因的文字资源:证书有问题、连不上、不是 RallyVox 服务
    fun probe(url: String): Int? {
        val connection = URL("${origin(url)}/api/state").openConnection() as HttpURLConnection
        return try {
            connection.connectTimeout = 6000
            connection.readTimeout = 6000
            if (connection.responseCode != HttpURLConnection.HTTP_OK) return R.string.probe_not_rallyvox
            if (JSONObject(connection.inputStream.bufferedReader().use { it.readText() }).has("member")) null else R.string.probe_not_rallyvox
        } catch (error: SSLException) {
            R.string.probe_tls
        } catch (error: IOException) {
            R.string.probe_unreachable
        } catch (error: JSONException) {
            R.string.probe_not_rallyvox
        } finally {
            connection.disconnect()
        }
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
