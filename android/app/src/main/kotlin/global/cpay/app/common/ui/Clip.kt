package global.cpay.app.common.ui

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.widget.Toast
import global.cpay.app.R

/**
 * Copie vers le presse-papiers (lot « protection des données », 2026-12-04). Le presse-papiers Android est lisible par
 * l'application au premier plan et affiché en aperçu par le système (Android 13+) : une valeur [sensitive] est marquée
 * `EXTRA_IS_SENSITIVE` (aperçu masqué) et effacée au bout de [SENSITIVE_TTL_MS] si elle y est encore.
 */
object Clip {
    private const val LABEL = "C-Pay"
    const val SENSITIVE_TTL_MS = 60_000L

    fun copy(ctx: Context, text: String, sensitive: Boolean = false, toast: Boolean = true) {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = ClipData.newPlainText(LABEL, text)
        if (sensitive && Build.VERSION.SDK_INT >= 33) {
            clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        }
        cm.setPrimaryClip(clip)
        if (sensitive && Build.VERSION.SDK_INT >= 28) {
            Handler(Looper.getMainLooper()).postDelayed({
                try {
                    if (cm.hasPrimaryClip() && cm.primaryClipDescription?.label == LABEL) cm.clearPrimaryClip()
                } catch (_: Exception) { }   // hors premier plan : lecture refusée (Android 10+), rien à faire
            }, SENSITIVE_TTL_MS)
        }
        if (toast) Toast.makeText(ctx, R.string.copied, Toast.LENGTH_SHORT).show()
    }
}
