package ve.gob.mppef.sirpefoffice.firma.ui.components

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalDensity

/**
 * Mantiene visible el campo cuando aparece el teclado.
 *
 * Adjunta un [BringIntoViewRequester], recuerda si el campo tiene el foco y
 * vuelve a pedir "traer a la vista" cada vez que cambia el inset del IME. No
 * basta con hacerlo en `onFocusChanged`: el teclado puede terminar de abrirse
 * después y dejar el campo otra vez debajo.
 */
@Composable
fun Modifier.focusBringIntoViewOnIme(): Modifier {
    val requester = remember { BringIntoViewRequester() }
    var focused by remember { mutableStateOf(false) }
    val density = LocalDensity.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0

    LaunchedEffect(imeVisible, focused) {
        if (imeVisible && focused) {
            requester.bringIntoView()
        }
    }

    return this
        .bringIntoViewRequester(requester)
        .onFocusChanged { focused = it.isFocused }
}
