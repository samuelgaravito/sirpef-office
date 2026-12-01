package ve.gob.mppef.sirpefoffice.firma

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import ve.gob.mppef.sirpefoffice.firma.data.parseExportUnlockQr

class ExportUnlockQrTest {

    private val token = "A".repeat(43)

    @Test
    fun `lee el token del QR de exportacion`() {
        assertEquals(token, parseExportUnlockQr("sirpef://export-unlock?t=$token"))
    }

    @Test
    fun `acepta el esquema en mayusculas`() {
        assertEquals(token, parseExportUnlockQr("SIRPEF://EXPORT-UNLOCK?t=$token"))
    }

    @Test
    fun `rechaza otros QR`() {
        assertNull(parseExportUnlockQr("https://example.com"))
        assertNull(parseExportUnlockQr("sirpef://otra-cosa?t=$token"))
    }

    @Test
    fun `rechaza tokens demasiado cortos o con caracteres raros`() {
        assertNull(parseExportUnlockQr("sirpef://export-unlock?t=corto"))
        assertNull(parseExportUnlockQr("sirpef://export-unlock?t=${"A".repeat(30)}%2F"))
    }
}
