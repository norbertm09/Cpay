package global.cpay.app

import android.app.Application
import global.cpay.app.common.ApiClient
import global.cpay.app.common.AppLock
import global.cpay.app.common.SessionManager

class CPlusApp : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        SessionManager.init(this)
        ApiClient.init(this)
        AppLock.install(this)   // lot protection des donnees (2026-12-04) : FLAG_SECURE partout + verrou de session
    }
    companion object {
        lateinit var instance: CPlusApp
            private set
    }
}
