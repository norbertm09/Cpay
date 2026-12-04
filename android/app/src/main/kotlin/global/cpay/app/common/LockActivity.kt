package global.cpay.app.common

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import global.cpay.app.R
import global.cpay.app.databinding.ActivityLockBinding
import kotlinx.coroutines.launch

/**
 * Écran de verrou (lot « protection des données », 2026-12-04) : posé par [AppLock] au-dessus de l'écran courant après
 * un long passage en arrière-plan ou une longue inactivité. Identité confirmée (biométrie / code de l'appareil) →
 * on revient exactement où l'on était ; sinon « Réessayer » ou « Se déconnecter ». Le bouton Retour n'est pas un
 * contournement : il envoie l'application en arrière-plan.
 */
class LockActivity : AppCompatActivity() {

    companion object {
        fun intent(ctx: Context): Intent = Intent(ctx, LockActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION)
    }

    private lateinit var b: ActivityLockBinding
    private var prompted = false
    @Volatile var unlocked = false
        private set

    override fun onCreate(s: Bundle?) {
        super.onCreate(s)
        b = ActivityLockBinding.inflate(layoutInflater)
        setContentView(b.root)
        b.tvName.text = SessionManager.userName ?: ""
        b.btnUnlock.setOnClickListener { prompt() }
        b.btnLogout.setOnClickListener { logout() }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { moveTaskToBack(true) }
        })
    }

    override fun onResume() {
        super.onResume()
        if (!SessionManager.isLoggedIn) { AppLock.onLoggedOut(); finish(); return }
        if (!prompted) { prompted = true; prompt() }
    }

    private fun prompt() {
        if (!BiometricHelper.isAvailable(this)) { unlock(); return }   // verrou retiré de l'appareil entre-temps
        b.btnUnlock.visibility = View.INVISIBLE
        BiometricHelper.authenticate(this,
            subtitle = getString(R.string.lock_subtitle),
            onSuccess = { unlock() },
            onError = { msg -> b.tvHint.text = msg; b.btnUnlock.visibility = View.VISIBLE },
            onCancel = { b.btnUnlock.visibility = View.VISIBLE })
    }

    private fun unlock() {
        unlocked = true
        AppLock.onUnlocked()
        finish()
    }

    private fun logout() {
        b.btnLogout.isEnabled = false; b.btnUnlock.isEnabled = false
        val type = SessionManager.userType
        lifecycleScope.launch {
            try { ApiClient.logout() } catch (_: Exception) { }
            global.cpay.app.common.ui.UiPrefs.onLogout()
            AppLock.onLoggedOut()
            AuthFlow.toLogin(this@LockActivity, type)
            finish()
        }
    }
}
