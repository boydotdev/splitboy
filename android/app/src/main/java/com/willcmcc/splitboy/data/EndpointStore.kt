package com.willcmcc.splitboy.data

import android.content.Context
import com.willcmcc.splitboy.BuildConfig
import java.net.URI

class EndpointStore(context: Context) {
    private val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    fun get(): String = preferences.getString(KEY, null)?.takeIf(String::isNotBlank)
        ?: normalize(BuildConfig.DEFAULT_BASE_URL).orEmpty()

    fun set(value: String): String {
        val normalized = normalize(value) ?: throw IllegalArgumentException(
            "Use HTTPS, or HTTP only for localhost development",
        )
        preferences.edit().putString(KEY, normalized).apply()
        return normalized
    }

    fun reset(): String {
        preferences.edit().remove(KEY).apply()
        return get()
    }

    companion object {
        private const val PREFERENCES = "splitboy_connection"
        private const val KEY = "base_url"

        fun normalize(value: String): String? {
            val trimmed = value.trim().trimEnd('/')
            if (trimmed.isBlank()) return null
            return runCatching {
                val uri = URI(trimmed)
                require(!uri.host.isNullOrBlank())
                require(uri.userInfo == null)
                require(uri.query == null && uri.fragment == null)
                val local = uri.host.equals("localhost", ignoreCase = true) ||
                    uri.host == "127.0.0.1" || uri.host == "::1"
                require(uri.scheme == "https" || (uri.scheme == "http" && local))
                uri.toString().trimEnd('/')
            }.getOrNull()
        }
    }
}
