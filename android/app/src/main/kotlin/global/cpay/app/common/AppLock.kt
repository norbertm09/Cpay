package global.cpay.app.common

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.Window
import android.view.WindowManager
import global.cpay.app.BuildConfig
import global.cpay.app.common.ui.UiPrefs
import global.cpay.app.onboarding.ForgotPasswordActivity
import global.cpay.app.onboarding.LoginActivity
import global.cpay.app.onboarding.ProfileSelectActivity
import global.cpay.app.onboarding.RegisterActivity
import global.cpay.app.onboarding.SplashActivity
import java.lang.ref.WeakReference

/**
 * Lot « protection des données » (2026-12-04) — protections appliquées à **toutes** les activités depuis l'Application :
 *
 *  1. `FLAG_SECURE` sur chaque fenêtre (release et staging) : aucune capture d'écran, aucun aperçu dans les applications
 *     récentes, aucune diffusion d'écran — jusqu'ici posé écran par écran (porteur, inscription, appairage oubliés).
 *  2. Verrou de session : après [LockPolicy.BACKGROUND_MS] en arrière-plan ou [LockPolicy.IDLE_MS] sans toucher l'écran,
 *     [LockActivity] redemande l'identité (biométrie de classe 3 ou code de l'appareil). Préférence « Déverrouillage
 *     biométrique » du profil (active par défaut) ; ignoré sans biométrie/code configuré.
 *
 * Les écrans d'authentification (splash, choix du profil, connexion, inscription, mot de passe oublié) ne sont jamais
 * verrouillés : on n'y est pas encore connecté, ou on s'en sort par la connexion.
 */
object AppLock : Application.ActivityLifecycleCallbacks {

    private const val CHECK_EVERY_MS = 30_000L
    private val NEVER_LOCKED: Set<Class<*>> = setOf(SplashActivity::class.java, ProfileSelectActivity::class.java,
        LoginActivity::class.java, RegisterActivity::class.java, ForgotPasswordActivity::class.java, LockActivity::class.java)

    private val handler = Handler(Looper.getMainLooper())
    private var started = 0
    @Volatile private var backgroundSince = 0L
    @Volatile private var lastInteraction = 0L
    @Volatile var locking = false
        private set
    private var current: WeakReference<Activity>? = null

    fun install(app: Application) {
        app.registerActivityLifecycleCallbacks(this)
    }

    private fun now() = SystemClock.elapsedRealtime()

    private fun state(activity: Activity) = LockPolicy.State(
        loggedIn = SessionManager.isLoggedIn && !SessionManager.refreshToken.isNullOrBlank(),
        lockEnabled = UiPrefs.biometricLock,
        biometricAvailable = BiometricHelper.isAvailable(activity),
        backgroundSince = backgroundSince,
        lastInteraction = lastInteraction,
        alreadyLocking = locking,
    )

    private fun lockIfNeeded(activity: Activity) {
        if (activity.javaClass in NEVER_LOCKED || activity.isFinishing) return
        if (LockPolicy.reason(now(), state(activity)) == LockPolicy.Reason.NONE) return
        locking = true
        activity.startActivity(LockActivity.intent(activity))
    }

    /** Appelé par [LockActivity] quand l'identité est confirmée. */
    fun onUnlocked() {
        locking = false
        backgroundSince = 0L
        lastInteraction = now()
    }

    /** Déconnexion depuis l'écran de verrou (ou ailleurs) : plus rien à protéger. */
    fun onLoggedOut() { locking = false; backgroundSince = 0L; lastInteraction = 0L }

    private val idleCheck = object : Runnable {
        override fun run() {
            current?.get()?.let { if (!locking) lockIfNeeded(it) }
            if (started > 0) handler.postDelayed(this, CHECK_EVERY_MS)
        }
    }

    // ─── Fenêtre : FLAG_SECURE + suivi des touches ────────────────────
    private class TouchWatcher(private val base: Window.Callback) : Window.Callback by base {
        override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
            lastInteraction = SystemClock.elapsedRealtime()
            return base.dispatchTouchEvent(event)
        }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        if (!BuildConfig.DEBUG) {
            activity.window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        }
        val cb = activity.window.callback
        if (cb != null && cb !is TouchWatcher) activity.window.callback = TouchWatcher(cb)
    }

    override fun onActivityStarted(activity: Activity) {
        val wasBackground = started == 0
        started++
        if (wasBackground) {
            lockIfNeeded(activity)
            if (!locking) { backgroundSince = 0L; lastInteraction = now() }
            handler.removeCallbacks(idleCheck)
            handler.postDelayed(idleCheck, CHECK_EVERY_MS)
        }
    }

    override fun onActivityResumed(activity: Activity) {
        current = WeakReference(activity)
        // Sur un lancement à chaud (le process existait mais toutes les activités avaient été détruites),
        // onActivityStarted a déjà posé le verrou si besoin ; rien de plus ici.
    }

    override fun onActivityPaused(activity: Activity) {}

    override fun onActivityStopped(activity: Activity) {
        started = (started - 1).coerceAtLeast(0)
        if (started == 0) {
            backgroundSince = now()
            handler.removeCallbacks(idleCheck)
        }
    }

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

    override fun onActivityDestroyed(activity: Activity) {
        if (activity is LockActivity && activity.isFinishing && !activity.unlocked) {
            // Écran de verrou détruit sans succès (déconnexion, tâche fermée) : on redemandera au prochain retour.
            locking = false
        }
        if (current?.get() === activity) current = null
    }
}
