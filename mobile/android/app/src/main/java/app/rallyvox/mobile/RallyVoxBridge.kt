package app.rallyvox.mobile

import android.webkit.JavascriptInterface

// 注入网页的 window.RallyVoxMobile。方法在 WebView 的 JS 线程上被调用:先切回主线程,
// 再核对当前页面是不是用户主动连接的社区(SSO 等外部页面也会被注入同名对象,来自它们的调用一律忽略)
class RallyVoxBridge(private val activity: MainActivity) {
    private fun onCommunity(block: () -> Unit) = activity.runOnUiThread { if (activity.onCommunity()) block() }

    // 进入 / 更新 / 离开语音
    @JavascriptInterface
    fun onVoiceState(inVoice: Boolean, guildName: String, roomName: String, muted: Boolean) = onCommunity {
        if (inVoice) activity.enterVoice(guildName, roomName, muted) else VoiceForegroundService.stop(activity)
    }

    // 扬声器 / 听筒(连着蓝牙或有线耳机时仍走耳机)
    @JavascriptInterface
    fun setSpeakerphone(enabled: Boolean) = onCommunity {
        VoiceForegroundService.speakerOn = enabled
        VoiceForegroundService.reroute(activity)
    }

    @JavascriptInterface
    fun openServerList() = onCommunity { activity.openServerList() }

    @JavascriptInterface
    fun requestIgnoreBatteryOptimization() = onCommunity { Battery.request(activity) }

    // 网页首次状态处理完(登录页、主界面或开服向导已就绪):淡出原生加载页
    @JavascriptInterface
    fun onAppReady() = onCommunity { activity.onAppReady() }

    // 网页「无法访问麦克风」引导里的「去开启麦克风权限」
    @JavascriptInterface
    fun requestMicPermission() = onCommunity { activity.requestMicPermission() }
}
