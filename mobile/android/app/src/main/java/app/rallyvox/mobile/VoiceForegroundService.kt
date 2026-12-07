package app.rallyvox.mobile

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

// 语音保活:人在语音频道时常驻前台(microphone 类型)+ 局部唤醒锁 + 通话音频路由;离开语音立即全部释放
class VoiceForegroundService : Service() {
    companion object {
        private const val CHANNEL = "voice"
        private const val NOTIFICATION = 1
        private const val ACTION_UPDATE = "update"
        private const val ACTION_ROUTE = "route"
        private const val ACTION_MUTE = "toggle-mute"
        private const val ACTION_LEAVE = "leave"

        private var running = false

        // 通知栏按钮的回调(MainActivity 挂上,转给网页的 window.__rallyvoxMobileAction)
        var onAction: ((String) -> Unit)? = null

        // 扬声器 / 听筒(没有蓝牙与有线耳机时生效);开黑默认外放
        var speakerOn = true

        // 进入 / 更新语音:首次启动前必须已获麦克风权限(Android 14+ 没有权限时 startForeground 会抛 SecurityException),
        // 没有就不启动;Android 12+ 后台重连时若系统拒绝启动前台服务(ForegroundServiceStartNotAllowedException),runCatching 吞掉不崩溃
        fun update(context: Context, guild: String, room: String, muted: Boolean) {
            val intent = Intent(context, VoiceForegroundService::class.java).setAction(ACTION_UPDATE)
                .putExtra("guild", guild).putExtra("room", room).putExtra("muted", muted)
            if (running) {
                runCatching { context.startService(intent) }
            } else if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                runCatching { ContextCompat.startForegroundService(context, intent) }
            }
        }

        fun reroute(context: Context) {
            if (running) runCatching { context.startService(Intent(context, VoiceForegroundService::class.java).setAction(ACTION_ROUTE)) }
        }

        // 直接 stopService:即使服务刚 startForegroundService 还没跑到 onCreate(running 仍为 false),也能干净取消,不留僵尸通知
        fun stop(context: Context) {
            context.stopService(Intent(context, VoiceForegroundService::class.java))
        }
    }

    private lateinit var audio: AudioManager
    private lateinit var wakeLock: PowerManager.WakeLock
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        audio = getSystemService(AudioManager::class.java)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
                description = getString(R.string.channel_desc)
                setSound(null, null)
                setShowBadge(false)
            },
        )
        // 不设超时:语音时长不定,离开语音(onDestroy)时释放
        wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RallyVox:voice").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    // 兼容部分 ROM 可能传入空 intent 的情况
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val intent = intent ?: return START_NOT_STICKY
        when (intent.action) {
            ACTION_MUTE -> onAction?.invoke(ACTION_MUTE)
            ACTION_LEAVE -> onAction?.invoke(ACTION_LEAVE)
            ACTION_ROUTE -> if (foreground) route()
            ACTION_UPDATE -> {
                val notification = notification(intent.getStringExtra("guild").orEmpty(), intent.getStringExtra("room").orEmpty(), intent.getBooleanExtra("muted", false))
                if (!foreground) {
                    // Android 11+(SDK 30)才有前台服务类型常量;低版本传 0,由 Manifest 的 foregroundServiceType 兜底
                    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
                    ServiceCompat.startForeground(this, NOTIFICATION, notification, type)
                    foreground = true
                    startAudio()
                } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                    ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                ) {
                    // 已在前台:只刷新通知文字(换频道、静音态),不再重复 startForeground
                    NotificationManagerCompat.from(this).notify(NOTIFICATION, notification)
                }
            }
        }
        // 进程被杀后不自动重启:语音连接在网页里,重启服务也接不回去
        return START_NOT_STICKY
    }

    // 从最近任务里划掉 App:网页(语音连接)已随界面销毁,保活立即收起
    override fun onTaskRemoved(rootIntent: Intent?) {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        stopAudio()
        if (wakeLock.isHeld) wakeLock.release()
        super.onDestroy()
    }

    private fun notification(guild: String, room: String, muted: Boolean) = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_stat_voice)
        .setContentTitle(getString(R.string.notif_title, guild))
        .setContentText(getString(R.string.notif_text, room))
        .setCategory(NotificationCompat.CATEGORY_SERVICE)
        .setOngoing(true)
        .setSilent(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
        .addAction(0, getString(if (muted) R.string.action_unmute else R.string.action_mute), action(ACTION_MUTE, 1))
        .addAction(0, getString(R.string.action_leave), action(ACTION_LEAVE, 2))
        .build()

    private fun action(name: String, code: Int) = PendingIntent.getService(
        this, code, Intent(this, VoiceForegroundService::class.java).setAction(name), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    // ===== 通话音频路由 =====
    // 设备插拔(蓝牙耳机连上 / 断开、插拔有线耳机)时重新选路;注册时会先按现有设备回调一次
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = route()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = route()
    }

    private fun startAudio() {
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        audio.registerAudioDeviceCallback(devices, null)
    }

    // 优先级:蓝牙耳机 > 有线 / USB 耳机 > 扬声器或听筒(按 speakerOn)
    private fun route() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val available = audio.availableCommunicationDevices
            val pick = { types: List<Int> -> available.firstOrNull { it.type in types } }
            val target = pick(listOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET))
                ?: pick(listOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET))
                ?: pick(listOf(if (speakerOn) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE))
            if (target != null) audio.setCommunicationDevice(target) else audio.clearCommunicationDevice()
        } else {
            legacyRoute()
        }
    }

    // Android 11 及以下:蓝牙走 SCO,其余靠扬声器开关(插着有线耳机时系统自动走耳机)
    @Suppress("DEPRECATION")
    private fun legacyRoute() {
        val outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
        val bluetooth = AudioDeviceInfo.TYPE_BLUETOOTH_SCO in outputs
        val wired = outputs.any { it == AudioDeviceInfo.TYPE_WIRED_HEADSET || it == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || it == AudioDeviceInfo.TYPE_USB_HEADSET }
        if (bluetooth) audio.startBluetoothSco() else audio.stopBluetoothSco()
        audio.isBluetoothScoOn = bluetooth
        audio.isSpeakerphoneOn = !bluetooth && !wired && speakerOn
    }

    // 清除通信设备、关 SCO 与扬声器,恢复 MODE_NORMAL
    @Suppress("DEPRECATION")
    private fun stopAudio() {
        if (!foreground) return
        audio.unregisterAudioDeviceCallback(devices)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audio.clearCommunicationDevice()
        } else {
            audio.stopBluetoothSco()
            audio.isBluetoothScoOn = false
            audio.isSpeakerphoneOn = false
        }
        audio.mode = AudioManager.MODE_NORMAL
    }
}
