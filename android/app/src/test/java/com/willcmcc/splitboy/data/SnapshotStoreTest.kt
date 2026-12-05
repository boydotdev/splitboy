package com.willcmcc.splitboy.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class SnapshotStoreTest {
    @Test fun `parses useful recent state defensively`() {
        val snapshot = SnapshotStore.parse(
            """{"modelStatus":"ready","processing":false,"online":false,"queueCount":-2,"totalCount":4,"currentFile":"Song.wav","progressMessage":"Separating sources","progressPercent":110,"updatedAt":123,"recent":[{"fileName":"Song.wav","duration":185.9,"stemMode":"4"},{"fileName":"Voice.mp3","duration":8,"stemMode":"unexpected"}]}""",
        )

        assertEquals("ready", snapshot.modelStatus)
        assertFalse(snapshot.online)
        assertEquals(0, snapshot.queueCount)
        assertEquals(4, snapshot.totalCount)
        assertEquals("Song.wav", snapshot.recent.first().fileName)
        assertEquals("Song.wav", snapshot.currentFile)
        assertEquals("Separating sources", snapshot.progressMessage)
        assertEquals(100, snapshot.progressPercent)
        assertEquals("2", snapshot.recent[1].stemMode)
    }
}
