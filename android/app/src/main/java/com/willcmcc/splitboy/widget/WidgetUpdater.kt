package com.willcmcc.splitboy.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import com.willcmcc.splitboy.MainActivity
import com.willcmcc.splitboy.R
import com.willcmcc.splitboy.data.SnapshotStore
import com.willcmcc.splitboy.data.SplitboySnapshot
import java.text.DateFormat
import java.util.Date

object WidgetUpdater {
    fun updateAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context)
        val quickIds = manager.getAppWidgetIds(ComponentName(context, QuickSplitWidgetProvider::class.java))
        val recentIds = manager.getAppWidgetIds(ComponentName(context, RecentSplitsWidgetProvider::class.java))
        if (quickIds.isNotEmpty()) updateQuick(context, manager, quickIds)
        if (recentIds.isNotEmpty()) updateRecent(context, manager, recentIds)
    }

    fun updateQuick(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val snapshot = SnapshotStore(context).get()
        ids.forEach { id ->
            val views = RemoteViews(context.packageName, R.layout.widget_quick_split)
            views.setOnClickPendingIntent(R.id.widget_root, openApp(context, null, id * 10))
            views.setOnClickPendingIntent(R.id.quick_two, openApp(context, "2", id * 10 + 2))
            views.setOnClickPendingIntent(R.id.quick_four, openApp(context, "4", id * 10 + 4))
            views.setTextViewText(R.id.widget_status, status(snapshot))
            manager.updateAppWidget(id, views)
        }
    }

    fun updateRecent(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val snapshot = SnapshotStore(context).get()
        ids.forEach { id ->
            val views = RemoteViews(context.packageName, R.layout.widget_recent_splits)
            views.setOnClickPendingIntent(R.id.widget_root, openApp(context, null, id * 100))
            views.setTextViewText(R.id.recent_status, recentStatus(snapshot))
            views.setTextViewText(R.id.recent_count, "${snapshot.totalCount} SAVED")
            val rows = listOf(R.id.recent_row_1, R.id.recent_row_2, R.id.recent_row_3)
            rows.forEachIndexed { index, viewId ->
                val track = snapshot.recent.getOrNull(index)
                val showEmpty = index == 0 && snapshot.recent.isEmpty()
                views.setViewVisibility(viewId, if (track != null || showEmpty) View.VISIBLE else View.GONE)
                views.setTextViewText(
                    viewId,
                    track?.let { "●  ${it.fileName}  ·  ${duration(it.duration)}  ·  ${it.stemMode} STEMS" }
                        ?: "NO SPLITS YET · TAP TO START",
                )
            }
            manager.updateAppWidget(id, views)
        }
    }

    internal fun status(snapshot: SplitboySnapshot): String = when {
        snapshot.processing -> "SPLITTING · ${snapshot.queueCount.coerceAtLeast(1)} ACTIVE"
        !snapshot.online -> "OFFLINE · ${snapshot.totalCount} SAVED LOCALLY"
        snapshot.error != null -> "LAST RUN NEEDS ATTENTION · TAP TO OPEN"
        snapshot.updatedAt == 0L -> "OPEN SPLITBOY TO SYNC"
        snapshot.modelStatus == "ready" -> "MODEL READY · ${snapshot.totalCount} SAVED"
        else -> "MODEL LOADS ON FIRST SPLIT · ${snapshot.totalCount} SAVED"
    }

    private fun recentStatus(snapshot: SplitboySnapshot): String = when {
        snapshot.processing -> "SEPARATION IN PROGRESS"
        !snapshot.online -> "OFFLINE CACHE · OPEN TO RETRY"
        snapshot.updatedAt <= 0L -> "LOCAL HISTORY · OPEN TO SYNC"
        else -> "LOCAL HISTORY · ${DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(snapshot.updatedAt)).uppercase()}"
    }

    internal fun duration(seconds: Double): String {
        val total = seconds.toInt().coerceAtLeast(0)
        return "%d:%02d".format(total / 60, total % 60)
    }

    private fun openApp(context: Context, stemMode: String?, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        stemMode?.let { intent.putExtra(MainActivity.EXTRA_STEM_MODE, it) }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
