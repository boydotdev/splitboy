package com.willcmcc.splitboy.processing

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.willcmcc.splitboy.MainActivity
import com.willcmcc.splitboy.R
import com.willcmcc.splitboy.data.SplitboySnapshot

/**
 * Keeps the app and WebView renderer eligible to run while its WASM worker separates audio.
 * The WebView remains owned by MainActivity; this service supplies Android's required visible
 * foreground contract and a partial wake lock while the activity is merely backgrounded.
 */
class ProcessingService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        createChannel()
        val power = getSystemService(POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "$packageName:stem-separation",
        ).apply {
            setReferenceCounted(false)
            acquire(MAX_RUNTIME_MILLIS)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = notification(
            context = this,
            fileName = intent?.getStringExtra(EXTRA_FILE),
            message = intent?.getStringExtra(EXTRA_MESSAGE),
            progress = intent?.getIntExtra(EXTRA_PROGRESS, 0)?.coerceIn(0, 100) ?: 0,
        )
        if (foregroundStarted) {
            notificationManager(this).notify(NOTIFICATION_ID, notification)
        } else if (Build.VERSION.SDK_INT >= 35) {
            // androidx.core 1.17 masks out the API 35 mediaProcessing bit and forwards type=none,
            // which Android 15+ rejects for targetSdk 35+. Use the platform API that owns the bit.
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING,
            )
        } else {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        }
        foregroundStarted = true
        activeSession = true
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        foregroundStarted = false
        activeSession = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    private fun createChannel() {
        createChannel(this)
    }

    companion object {
        private const val CHANNEL_ID = "stem-separation"
        private const val NOTIFICATION_ID = 4201
        private const val ACTION_START = "com.willcmcc.splitboy.processing.START"
        private const val EXTRA_FILE = "file"
        private const val EXTRA_MESSAGE = "message"
        private const val EXTRA_PROGRESS = "progress"
        private const val MAX_RUNTIME_MILLIS = 6 * 60 * 60 * 1000L
        @Volatile private var activeSession = false

        fun start(context: Context, snapshot: SplitboySnapshot) {
            val intent = Intent(context, ProcessingService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_FILE, snapshot.currentFile)
                .putExtra(EXTRA_MESSAGE, snapshot.progressMessage)
                .putExtra(EXTRA_PROGRESS, snapshot.progressPercent)
            activeSession = true
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (error: RuntimeException) {
                activeSession = false
                throw error
            }
        }

        fun update(context: Context, snapshot: SplitboySnapshot): Boolean {
            if (!activeSession) return false
            createChannel(context)
            notificationManager(context).notify(
                NOTIFICATION_ID,
                notification(
                    context = context,
                    fileName = snapshot.currentFile,
                    message = snapshot.progressMessage,
                    progress = snapshot.progressPercent,
                ),
            )
            return true
        }

        fun stop(context: Context) {
            activeSession = false
            context.stopService(Intent(context, ProcessingService::class.java))
        }

        private fun notification(
            context: Context,
            fileName: String?,
            message: String?,
            progress: Int,
        ): Notification {
            val open = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val detail = message?.takeIf(String::isNotBlank) ?: "Separating stems on this device"
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_splitboy_monochrome)
                .setContentTitle(fileName?.takeIf(String::isNotBlank) ?: "Splitboy is processing")
                .setContentText(detail)
                .setStyle(NotificationCompat.BigTextStyle().bigText(detail))
                .setContentIntent(open)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setProgress(100, progress.coerceIn(0, 100), progress <= 0)
                .build()
        }

        private fun createChannel(context: Context) {
            notificationManager(context).createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Stem separation",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Shows progress while Splitboy processes stems in the background"
                    setShowBadge(false)
                },
            )
        }

        private fun notificationManager(context: Context) =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    }
}
