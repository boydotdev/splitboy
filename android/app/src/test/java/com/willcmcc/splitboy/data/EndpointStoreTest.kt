package com.willcmcc.splitboy.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EndpointStoreTest {
    @Test fun `normalizes secure endpoints`() {
        assertEquals("https://app.splitboy.com", EndpointStore.normalize(" https://app.splitboy.com/ "))
        assertEquals("https://mini.example.test/path", EndpointStore.normalize("https://mini.example.test/path/"))
    }

    @Test fun `allows only loopback cleartext`() {
        assertEquals("http://127.0.0.1:5173", EndpointStore.normalize("http://127.0.0.1:5173/"))
        assertEquals("http://localhost:5173", EndpointStore.normalize("http://localhost:5173"))
        assertNull(EndpointStore.normalize("http://192.168.1.20:5173"))
    }

    @Test fun `rejects embedded credentials and URL state`() {
        assertNull(EndpointStore.normalize("https://user:pass@app.splitboy.com"))
        assertNull(EndpointStore.normalize("https://app.splitboy.com/?token=secret"))
        assertNull(EndpointStore.normalize("not a url"))
    }
}
