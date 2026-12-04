package global.cpay.app.db

import global.cpay.app.common.KeystoreCipher
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import javax.crypto.KeyGenerator

/** Lot protection des donnees (2026-12-04) : champs personnels des transactions scelles avant Room, rouverts a la lecture. */
class CacheManagerSealTest {

    private val cipher = KeystoreCipher { KeyGenerator.getInstance("AES").apply { init(256) }.generateKey() }

    @After fun reset() { CacheManager.useCipher(null) }

    private fun entity() = TransactionEntity(
        txnId = "txn-42", type = "collect", amount = 2500.0, currency = "XAF", status = "completed", method = "mtn_cg",
        initiatedAt = "2026-12-04T09:00:00", authCode = "A1B2C3", customerPhone = "+242066123456",
        description = "Client Mbemba", userType = "merchant",
    )

    @Test fun `telephone, code d autorisation et description ne sont jamais en clair dans l entite stockee`() {
        CacheManager.useCipher(cipher)
        val base = entity()
        val sealed = CacheManager.sealEntity(base)
        for (v in listOf(sealed.authCode!!, sealed.customerPhone!!, sealed.description!!)) {
            assertFalse(v.contains("A1B2C3")); assertFalse(v.contains("066123456")); assertFalse(v.contains("Mbemba"))
        }
        // colonnes de tri / purge inchangees
        assertEquals("txn-42", sealed.txnId); assertEquals("2026-12-04T09:00:00", sealed.initiatedAt); assertEquals(2500.0, sealed.amount, 0.0)
        assertEquals(base, CacheManager.openEntity(sealed).copy(cachedAt = base.cachedAt))
    }

    @Test fun `une valeur deplacee sur une autre transaction ou une autre cle devient absente`() {
        CacheManager.useCipher(cipher)
        val sealed = CacheManager.sealEntity(entity())
        val moved = CacheManager.openEntity(sealed.copy(txnId = "txn-43"))
        assertNull(moved.customerPhone); assertNull(moved.authCode); assertNull(moved.description)
        CacheManager.useCipher(KeystoreCipher { KeyGenerator.getInstance("AES").apply { init(256) }.generateKey() })
        assertNull(CacheManager.openEntity(sealed).customerPhone)
    }

    @Test fun `champs nuls conserves nuls`() {
        CacheManager.useCipher(cipher)
        val e = CacheManager.sealEntity(entity().copy(authCode = null, customerPhone = null, description = null))
        assertNull(e.authCode); assertNull(e.customerPhone); assertNull(e.description)
    }
}
