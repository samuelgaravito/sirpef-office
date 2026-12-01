package ve.gob.mppef.sirpefoffice.firma.data

import java.net.URLDecoder

/**
 * Extrae el token del QR que genera la web para desbloquear la exportación.
 *
 * Formato aceptado: `sirpef://export-unlock?t=<token>`.
 * Cualquier otro QR se rechaza sin llamar a la API.
 */
fun parseExportUnlockQr(raw: String): String? {
    val value = raw.trim()
    if (!value.startsWith("sirpef://export-unlock?", ignoreCase = true)) return null

    val query = value.substringAfter('?', "")
    if (query.isEmpty()) return null

    val token = query
        .split('&')
        .map { it.split('=', limit = 2) }
        .firstOrNull { it.size == 2 && it[0] == "t" }
        ?.get(1)
        ?.let { encoded ->
            runCatching { URLDecoder.decode(encoded, Charsets.UTF_8.name()) }.getOrNull()
        }
        ?.trim()
        .orEmpty()

    if (token.length !in 20..200) return null
    if (!token.matches(Regex("^[A-Za-z0-9_-]+$"))) return null
    return token
}
