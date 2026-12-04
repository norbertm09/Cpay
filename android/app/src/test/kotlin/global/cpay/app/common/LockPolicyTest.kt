package global.cpay.app.common

import global.cpay.app.common.LockPolicy.Reason
import org.junit.Assert.assertEquals
import org.junit.Test

/** Lot protection des donnees (2026-12-04) : regles du verrou de session (AppLock), sans Android. */
class LockPolicyTest {

    private fun st(loggedIn: Boolean = true, enabled: Boolean = true, bio: Boolean = true,
                   bg: Long = 0L, touch: Long = 0L, locking: Boolean = false) =
        LockPolicy.State(loggedIn, enabled, bio, bg, touch, locking)

    private val now = 1_000_000L

    @Test fun `verrou apres 5 minutes en arriere-plan, pas avant`() {
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(bg = now - LockPolicy.BACKGROUND_MS + 1)))
        assertEquals(Reason.BACKGROUND, LockPolicy.reason(now, st(bg = now - LockPolicy.BACKGROUND_MS)))
        assertEquals(Reason.BACKGROUND, LockPolicy.reason(now, st(bg = now - 3 * LockPolicy.BACKGROUND_MS)))
    }

    @Test fun `verrou apres 10 minutes sans toucher l ecran au premier plan`() {
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(touch = now - LockPolicy.IDLE_MS + 1)))
        assertEquals(Reason.IDLE, LockPolicy.reason(now, st(touch = now - LockPolicy.IDLE_MS)))
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(touch = 0L)))   // jamais touche depuis le retour : pas d'inactivite mesurable
    }

    @Test fun `jamais de verrou sans session, preference desactivee, sans biometrie, ou deja en cours`() {
        val late = now - 2 * LockPolicy.BACKGROUND_MS
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(loggedIn = false, bg = late)))
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(enabled = false, bg = late)))
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(bio = false, bg = late)))
        assertEquals(Reason.NONE, LockPolicy.reason(now, st(bg = late, locking = true)))
    }

    @Test fun `l arriere-plan prime sur l inactivite`() {
        assertEquals(Reason.BACKGROUND, LockPolicy.reason(now, st(bg = now - LockPolicy.BACKGROUND_MS, touch = now - LockPolicy.IDLE_MS)))
    }
}
