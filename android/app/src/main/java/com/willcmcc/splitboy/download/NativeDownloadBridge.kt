package com.willcmcc.splitboy.download

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream

class NativeDownloadBridge(
    private val context: Context,
    private val userInitiated: () -> Boolean,
) {
    private var output: OutputStream? = null
    private var uri: Uri? = null
    private var displayName: String? = null
    private var publicDownload = false

    @JavascriptInterface
    @Synchronized
    fun beginDownload(fileName: String, mimeType: String, expectedBytes: Long): Boolean = runCatching {
        closeAndDelete()
        require(userInitiated()) { "Tap Download in Splitboy before saving a file" }
        require(expectedBytes in 0..MAX_DOWNLOAD_BYTES) { "Download is too large" }
        val safeName = sanitize(fileName)
        displayName = safeName
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType.ifBlank { "application/octet-stream" })
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Splitboy")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: error("Could not create the download")
            output = context.contentResolver.openOutputStream(uri!!, "w")
                ?: error("Could not open the download")
            publicDownload = true
        } else {
            val directory = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "Splitboy")
                .apply { mkdirs() }
            val file = uniqueFile(directory, safeName)
            uri = Uri.fromFile(file)
            output = FileOutputStream(file)
            publicDownload = false
        }
        true
    }.getOrElse {
        closeAndDelete()
        false
    }

    @JavascriptInterface
    @Synchronized
    fun writeDownloadChunk(base64: String): Boolean = runCatching {
        require(base64.length <= MAX_BASE64_CHUNK) { "Download chunk is too large" }
        val stream = output ?: error("No download is active")
        stream.write(Base64.decode(base64, Base64.DEFAULT))
        true
    }.getOrElse {
        closeAndDelete()
        false
    }

    @JavascriptInterface
    @Synchronized
    fun finishDownload(): Boolean = runCatching {
        val completedUri = uri ?: error("No download is active")
        output?.flush()
        output?.close()
        output = null
        if (publicDownload && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            context.contentResolver.update(
                completedUri,
                ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) },
                null,
                null,
            )
        }
        toast("Saved ${displayName ?: "Splitboy download"} to Downloads/Splitboy")
        uri = null
        displayName = null
        publicDownload = false
        true
    }.getOrElse {
        closeAndDelete()
        false
    }

    @JavascriptInterface
    @Synchronized
    fun failDownload(message: String) {
        closeAndDelete()
        toast("Download failed: ${message.take(120)}")
    }

    @Synchronized
    fun cancel() = closeAndDelete()

    private fun closeAndDelete() {
        runCatching { output?.close() }
        output = null
        uri?.let { activeUri ->
            if (publicDownload) runCatching { context.contentResolver.delete(activeUri, null, null) }
            else runCatching { File(activeUri.path.orEmpty()).delete() }
        }
        uri = null
        displayName = null
        publicDownload = false
    }

    private fun toast(message: String) {
        android.os.Handler(context.mainLooper).post {
            Toast.makeText(context, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun sanitize(value: String): String {
        val cleaned = value.substringAfterLast('/').replace(Regex("[^A-Za-z0-9._() -]"), "_").trim()
        return cleaned.take(120).ifBlank { "splitboy-download" }
    }

    private fun uniqueFile(directory: File, fileName: String): File {
        val initial = File(directory, fileName)
        if (!initial.exists()) return initial
        val dot = fileName.lastIndexOf('.')
        val base = if (dot > 0) fileName.substring(0, dot) else fileName
        val extension = if (dot > 0) fileName.substring(dot) else ""
        var index = 2
        while (File(directory, "$base ($index)$extension").exists()) index++
        return File(directory, "$base ($index)$extension")
    }

    private companion object {
        const val MAX_DOWNLOAD_BYTES = 2L * 1024 * 1024 * 1024
        const val MAX_BASE64_CHUNK = 512 * 1024
    }
}
