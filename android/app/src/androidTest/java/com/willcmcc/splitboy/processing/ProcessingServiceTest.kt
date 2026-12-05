package com.willcmcc.splitboy.processing

import android.app.ActivityManager
import android.content.Context
import android.os.ParcelFileDescriptor
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.lifecycle.Lifecycle
import com.willcmcc.splitboy.MainActivity
import com.willcmcc.splitboy.data.SplitboySnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ProcessingServiceTest {
    @Test
    fun startsOnceAndAcceptsProgressUpdates() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val snapshot = SplitboySnapshot(
            processing = true,
            currentFile = "background-check.wav",
            progressMessage = "Preparing local separation",
            progressPercent = 1,
        )

        try {
            allowBackgroundServiceStart(context)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { activity: MainActivity ->
                    ProcessingService.start(activity.applicationContext, snapshot)
                }

                val first = awaitRunningService(context)
                assertTrue(first.foreground)

                scenario.moveToState(Lifecycle.State.CREATED)
                assertTrue(
                    ProcessingService.update(
                        context,
                        snapshot.copy(progressMessage = "Separating sources · 1 of 2", progressPercent = 50),
                    ),
                )
                val afterUpdate = awaitRunningService(context)
                assertEquals(first.pid, afterUpdate.pid)
                assertTrue(afterUpdate.foreground)

                ProcessingService.stop(context)
                assertFalse(ProcessingService.update(context, snapshot.copy(progressPercent = 75)))
            }
        } finally {
            ProcessingService.stop(context)
        }
    }

    private fun allowBackgroundServiceStart(context: Context) {
        // Keep this connected test deterministic when a lab device has a secure keyguard showing.
        // Product starts still come from the visible, user-triggered Activity path.
        val descriptor = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(
            "cmd deviceidle tempwhitelist -d 60000 ${context.packageName}",
        )
        ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes() }
    }

    @Suppress("DEPRECATION")
    private fun awaitRunningService(context: Context): ActivityManager.RunningServiceInfo {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        repeat(50) {
            val running = manager.getRunningServices(20).firstOrNull {
                it.service.className == ProcessingService::class.java.name && it.foreground
            }
            if (running != null) return running
            Thread.sleep(100)
        }
        throw AssertionError("ProcessingService did not enter the foreground")
    }
}
