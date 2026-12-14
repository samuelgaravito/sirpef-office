package ve.gob.mppef.sirpefoffice.firma.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import retrofit2.HttpException
import java.io.File

/**
 * Vista previa descargada del servidor. La versión y la huella del contenido
 * permiten saber si la web modificó el documento después de esta descarga.
 */
data class PdfPreview(
    val file: File,
    val version: Int?,
    val contentSha256: String?,
)

class PdfCache(private val context: Context) {

    /**
     * Descarga el PDF del documento y devuelve también la versión exacta que
     * sirvió el backend (`X-Document-Version`). El archivo lleva la versión en
     * el nombre y se descartan las copias anteriores del mismo documento.
     */
    suspend fun download(
        api: SirpefApi,
        documentId: String,
        sealed: Boolean,
        version: Int? = null,
    ): PdfPreview {
        val response = api.documentPdf(documentId, if (sealed) 1 else 0)
        if (!response.isSuccessful) throw HttpException(response)
        val body = response.body()
            ?: throw IllegalStateException("La vista previa llegó vacía.")

        val documentVersion = response.headers()["X-Document-Version"]
            ?.trim()
            ?.toIntOrNull()
            ?: version
        val contentSha256 = response.headers()["X-Content-Sha256"]
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val kind = if (sealed) "sellado" else "actual"
        val versionLabel = documentVersion?.toString() ?: "sin-version"
        val file = File(context.cacheDir, "documento-$documentId-$kind-v$versionLabel.pdf")
        val temp = File.createTempFile("documento-$documentId-", ".part", context.cacheDir)

        try {
            body.byteStream().use { input ->
                temp.outputStream().use { output -> input.copyTo(output) }
            }
        } catch (error: Exception) {
            temp.delete()
            throw error
        } finally {
            body.close()
        }

        if (file.exists()) file.delete()
        if (!temp.renameTo(file)) {
            temp.copyTo(file, overwrite = true)
            temp.delete()
        }

        // La app solo debe conservar la última vista de cada documento.
        context.cacheDir.listFiles()?.forEach { old ->
            if (old.name.startsWith("documento-$documentId-") && old.name != file.name) {
                old.delete()
            }
        }

        return PdfPreview(
            file = file,
            version = documentVersion,
            contentSha256 = contentSha256,
        )
    }

    suspend fun downloadCertificatePdf(api: SirpefApi, documentId: String): File {
        val file = File(context.cacheDir, "certificado-$documentId.pdf")
        val body = api.certificatePdf(documentId)
        body.byteStream().use { input ->
            file.outputStream().use { output -> input.copyTo(output) }
        }
        body.close()
        return file
    }

    fun clear() {
        context.cacheDir.listFiles()?.forEach { file ->
            if (file.name.startsWith("documento-") || file.name.startsWith("certificado-")) {
                file.delete()
            }
        }
    }

    fun render(file: File, maxWidth: Int = 1000, maxPages: Int = 8): List<ImageBitmap> {
        if (!file.exists() || file.length() == 0L) return emptyList()
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = PdfRenderer(descriptor)
        val pages = mutableListOf<ImageBitmap>()
        try {
            val count = minOf(renderer.pageCount, maxPages)
            for (index in 0 until count) {
                val page = renderer.openPage(index)
                try {
                    if (page.width <= 0 || page.height <= 0) continue
                    val width = maxWidth
                    val height = (width.toFloat() * page.height / page.width).toInt().coerceAtLeast(1)
                    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                    bitmap.eraseColor(Color.WHITE)
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    pages.add(bitmap.asImageBitmap())
                } finally {
                    page.close()
                }
            }
        } finally {
            renderer.close()
            descriptor.close()
        }
        return pages
    }
}
