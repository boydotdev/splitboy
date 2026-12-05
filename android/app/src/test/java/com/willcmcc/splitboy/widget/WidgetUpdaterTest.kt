package com.willcmcc.splitboy.widget

import com.willcmcc.splitboy.data.SplitboySnapshot
import org.junit.Assert.assertEquals
import org.junit.Test

class WidgetUpdaterTest {
    @Test fun `status prioritizes active and offline states`() {
        assertEquals(
            "SPLITTING · 2 ACTIVE",
            WidgetUpdater.status(SplitboySnapshot(processing = true, queueCount = 2, online = false)),
        )
        assertEquals(
            "OFFLINE · 3 SAVED LOCALLY",
            WidgetUpdater.status(SplitboySnapshot(online = false, totalCount = 3)),
        )
    }

    @Test fun `formats durations`() {
        assertEquals("0:00", WidgetUpdater.duration(-4.0))
        assertEquals("3:05", WidgetUpdater.duration(185.9))
    }
}
