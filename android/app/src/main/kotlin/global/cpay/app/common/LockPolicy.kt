package global.cpay.app.common

/**
 * Lot « protection des données » (2026-12-04) : règles pures du verrou de session, sans dépendance Android (testées
 * par LockPolicyTest). [AppLock] fournit les horloges et les états ; cette classe décide.
 */
object LockPolicy {
    /** Durée en arrière-plan (app masquée, écran éteint) au-delà de laquelle l'identité est redemandée. */
    const val BACKGROUND_MS = 5 * 60_000L
    /** Inactivité au premier plan (aucune touche) au-delà de laquelle l'identité est redemandée — caisse laissée ouverte. */
    const val IDLE_MS = 10 * 60_000L

    class State(
        val loggedIn: Boolean,
        val lockEnabled: Boolean,
        val biometricAvailable: Boolean,
        /** Instant (ms monotone) du passage en arrière-plan, 0 si au premier plan ou jamais passé en arrière-plan. */
        val backgroundSince: Long,
        /** Instant (ms monotone) de la dernière interaction au premier plan. */
        val lastInteraction: Long,
        val alreadyLocking: Boolean,
    )

    enum class Reason { NONE, BACKGROUND, IDLE }

    fun reason(now: Long, s: State): Reason {
        if (s.alreadyLocking || !s.loggedIn || !s.lockEnabled || !s.biometricAvailable) return Reason.NONE
        if (s.backgroundSince > 0 && now - s.backgroundSince >= BACKGROUND_MS) return Reason.BACKGROUND
        if (s.lastInteraction > 0 && now - s.lastInteraction >= IDLE_MS) return Reason.IDLE
        return Reason.NONE
    }
}
