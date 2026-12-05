package com.willcmcc.splitboy.data

import android.content.Context
import org.json.JSONObject

data class RecentTrack(
    val fileName: String,
    val duration: Double,
    val stemMode: String,
)

data class SplitboySnapshot(
    val modelStatus: String = "loading",
    val processing: Boolean = false,
    val online: Boolean = true,
    val queueCount: Int = 0,
    val totalCount: Int = 0,
    val currentFile: String? = null,
    val progressMessage: String? = null,
    val progressPercent: Int = 0,
    val recent: List<RecentTrack> = emptyList(),
    val error: String? = null,
    val updatedAt: Long = 0,
)

class SnapshotStore(context: Context) {
    private val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    fun save(raw: String): SplitboySnapshot {
        val parsed = parse(raw)
        preferences.edit().putString(KEY, raw).apply()
        return parsed
    }

    fun get(): SplitboySnapshot = preferences.getString(KEY, null)
        ?.let { runCatching { parse(it) }.getOrNull() }
        ?: SplitboySnapshot()

    companion object {
        private const val PREFERENCES = "splitboy_snapshot"
        private const val KEY = "latest"

        fun parse(raw: String): SplitboySnapshot {
            val root = JSONObject(raw)
            val recentJson = root.optJSONArray("recent")
            val recent = buildList {
                if (recentJson != null) {
                    for (index in 0 until minOf(recentJson.length(), 10)) {
                        val item = recentJson.optJSONObject(index) ?: continue
                        val fileName = item.optString("fileName").trim()
                        if (fileName.isBlank()) continue
                        add(
                            RecentTrack(
                                fileName = fileName,
                                duration = item.optDouble("duration", 0.0).coerceAtLeast(0.0),
                                stemMode = if (item.optString("stemMode") == "4") "4" else "2",
                            ),
                        )
                    }
                }
            }
            return SplitboySnapshot(
                modelStatus = root.optString("modelStatus", "loading"),
                processing = root.optBoolean("processing", false),
                online = root.optBoolean("online", true),
                queueCount = root.optInt("queueCount", 0).coerceAtLeast(0),
                totalCount = root.optInt("totalCount", recent.size).coerceAtLeast(recent.size),
                currentFile = root.optString("currentFile").trim().takeIf(String::isNotBlank),
                progressMessage = root.optString("progressMessage").trim().takeIf(String::isNotBlank),
                progressPercent = root.optInt("progressPercent", 0).coerceIn(0, 100),
                recent = recent,
                error = root.optString("error").takeIf(String::isNotBlank),
                updatedAt = root.optLong("updatedAt", 0).coerceAtLeast(0),
            )
        }
    }
}
