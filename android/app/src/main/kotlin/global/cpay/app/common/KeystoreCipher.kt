package global.cpay.app.common

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Chiffrement de valeurs applicatives par une clé AES-256 **non exportable** du Keystore Android (lot « protection des
 * données » du 4 décembre 2026, extrait de [SecureStore] pour servir aussi au cache local Room).
 *
 * Chaque valeur est scellée en AES-GCM avec un IV aléatoire par écriture et un libellé ([seal] `aad`) comme donnée
 * authentifiée : une valeur recopiée sous un autre libellé ne se déchiffre pas. Format stocké : « hex(iv):hex(chiffré+tag) ».
 * Une valeur illisible (clé régénérée après réinitialisation, fichier altéré) est rendue absente (`null`), jamais levée.
 *
 * La fabrique de clé est injectable pour les tests JVM (clé AES en mémoire, pas de Keystore).
 */
class KeystoreCipher(private val keyProvider: () -> SecretKey) {

    companion object {
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128

        /** Clé du Keystore Android sous l'alias donné (créée au premier usage). */
        fun forKeystore(alias: String): KeystoreCipher = KeystoreCipher { keystoreKey(alias) }

        private fun keystoreKey(alias: String): SecretKey {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
            val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            gen.init(
                KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build()
            )
            return gen.generateKey()
        }

        internal fun hex(bytes: ByteArray): String = buildString(bytes.size * 2) { for (b in bytes) append(String.format("%02x", b)) }
        internal fun unhex(s: String): ByteArray? {
            if (s.length % 2 != 0) return null
            return try { ByteArray(s.length / 2) { i -> s.substring(i * 2, i * 2 + 2).toInt(16).toByte() } } catch (_: NumberFormatException) { null }
        }
    }

    @Volatile private var key: SecretKey? = null
    private fun key(): SecretKey = key ?: synchronized(this) { key ?: keyProvider().also { key = it } }

    /** Scelle [plain] sous le libellé [aad]. Lève si le Keystore est indisponible (l'appelant décide : ne pas mettre en cache). */
    fun seal(aad: String, plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return hex(cipher.iv) + ":" + hex(ct)
    }

    /** Rend la valeur en clair, ou null si [stored] est vide, mal formée, altérée ou scellée sous un autre libellé / une autre clé. */
    fun open(aad: String, stored: String?): String? {
        if (stored.isNullOrEmpty()) return null
        val sep = stored.indexOf(':'); if (sep <= 0) return null
        val iv = unhex(stored.substring(0, sep)) ?: return null
        val ct = unhex(stored.substring(sep + 1)) ?: return null
        if (iv.size != IV_BYTES) return null
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, iv))
            cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(ct), Charsets.UTF_8)
        } catch (_: Exception) { null }   // AEADBadTagException, clé changée, Keystore indisponible : valeur absente
    }

    /** Variante tolérante de [seal] : null si le Keystore refuse (la valeur n'est alors simplement pas conservée). */
    fun sealOrNull(aad: String, plain: String?): String? =
        if (plain == null) null else try { seal(aad, plain) } catch (_: Exception) { null }
}
