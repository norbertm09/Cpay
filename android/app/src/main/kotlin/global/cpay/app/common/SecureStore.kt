package global.cpay.app.common

import android.content.Context
import android.content.SharedPreferences
import javax.crypto.SecretKey

/**
 * Lot « dépréciations Android » (2026-11-12) : remplace androidx.security.crypto (EncryptedSharedPreferences, MasterKey),
 * dont toutes les API sont dépréciées depuis la 1.1.0 au profit du Keystore Android utilisé directement.
 *
 * Chaque valeur est chiffrée par [KeystoreCipher] (AES-256-GCM, clé non exportable du Keystore, alias [KEY_ALIAS], IV
 * aléatoire par écriture, nom de l'entrée comme donnée authentifiée). Le stockage est un SharedPreferences ordinaire
 * contenant « hex(iv) : hex(chiffré+tag) ». Une valeur illisible (clé Keystore régénérée après réinitialisation, fichier
 * altéré) est traitée comme absente : l'utilisateur se reconnecte.
 *
 * La fabrique de clé est injectable pour les tests JVM (clé AES en mémoire, pas de Keystore).
 */
class SecureStore(private val prefs: SharedPreferences, private val cipher: KeystoreCipher) {

    constructor(prefs: SharedPreferences, keyProvider: () -> SecretKey) : this(prefs, KeystoreCipher(keyProvider))

    companion object {
        private const val KEY_ALIAS = "cpay_session_v2"

        /** Magasin applicatif adossé au Keystore Android ([name] = fichier SharedPreferences). */
        fun forContext(context: Context, name: String): SecureStore =
            SecureStore(context.getSharedPreferences(name, Context.MODE_PRIVATE), KeystoreCipher.forKeystore(KEY_ALIAS))

        internal fun hex(bytes: ByteArray): String = KeystoreCipher.hex(bytes)
        internal fun unhex(s: String): ByteArray? = KeystoreCipher.unhex(s)
    }

    fun getString(name: String, default: String? = null): String? = cipher.open(name, prefs.getString(name, null)) ?: default
    fun getLong(name: String, default: Long = 0L): Long = getString(name)?.toLongOrNull() ?: default
    fun contains(name: String): Boolean = prefs.contains(name)
    val isEmpty: Boolean get() = prefs.all.isEmpty()

    fun edit(): Editor = Editor()

    inner class Editor internal constructor() {
        private val e = prefs.edit()
        fun putString(name: String, value: String?): Editor = apply { if (value == null) e.remove(name) else e.putString(name, cipher.seal(name, value)) }
        fun putLong(name: String, value: Long): Editor = apply { e.putString(name, cipher.seal(name, value.toString())) }
        fun remove(name: String): Editor = apply { e.remove(name) }
        fun clear(): Editor = apply { e.clear() }
        fun apply() = e.apply()
        fun commit(): Boolean = e.commit()
    }
}
