package app.rallyvox.mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

// 电池优化豁免:锁屏 / 切去玩游戏时系统更不容易掐掉语音
object Battery {
    fun ignoring(context: Context): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

    // 国产定制 ROM(HyperOS / ColorOS / OriginOS / HarmonyOS 等)可能去掉了系统的豁免弹窗或设置页:
    // 依次尝试「豁免弹窗 → 电池优化列表 → 应用详情页」,打开第一个能打开的;没有对应页面(ActivityNotFoundException)
    // 或被 ROM 拦截(SecurityException)时换下一个,都打不开就什么也不做,绝不崩溃
    fun request(activity: Activity) {
        val pkg = Uri.parse("package:${activity.packageName}")
        listOf(
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg),
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg),
        ).firstOrNull { intent -> runCatching { activity.startActivity(intent) }.isSuccess }
    }
}
