package app.rallyvox.mobile

import android.app.Activity
import android.content.res.Configuration
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

// Android 15+ 强制 Edge-to-Edge;8–14 也主动开启,各版本行为一致:
// 状态栏、底部手势栏、刘海与软键盘(systemBars + displayCutout + ime)的边距统一垫在 view 外,内容不被遮挡
fun applySystemInsets(activity: Activity, view: View) {
    WindowCompat.setDecorFitsSystemWindows(activity.window, false)
    val light = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES
    WindowInsetsControllerCompat(activity.window, activity.window.decorView).apply {
        isAppearanceLightStatusBars = light
        isAppearanceLightNavigationBars = light
    }
    ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
        val edge = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
        v.setPadding(edge.left, edge.top, edge.right, edge.bottom)
        WindowInsetsCompat.CONSUMED
    }
}
