package global.cpay.app.common

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** Lot protection des donnees (2026-12-04) : chiffreur partage par la session et le cache Room, sur JVM (cle en memoire). */
class KeystoreCipherTest {

    private fun jvmKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test fun `scelle et rouvre sous le meme libelle, jamais en clair, IV distinct a chaque ecriture`() {
        val c = KeystoreCipher { jvmKey() }
        val a = c.seal("cash_summary_u1", """{"balance":12500,"cur":"XAF"}""")
        assertFalse(a.contains("12500")); assertTrue(a.matches(Regex("[0-9a-f]{24}:[0-9a-f]+")))
        assertEquals("""{"balance":12500,"cur":"XAF"}""", c.open("cash_summary_u1", a))
        assertNotEquals(a, c.seal("cash_summary_u1", """{"balance":12500,"cur":"XAF"}"""))
    }

    @Test fun `un autre libelle, une alteration, un format inconnu ou une autre cle rendent null sans lever`() {
        val c = KeystoreCipher { jvmKey() }
        val a = c.seal("txn-1:phone", "+242066123456")
        assertNull(c.open("txn-2:phone", a))
        assertNull(c.open("txn-1:phone", a.dropLast(2) + "00"))
        assertNull(c.open("txn-1:phone", "pas-un-scelle")); assertNull(c.open("txn-1:phone", "")); assertNull(c.open("txn-1:phone", null))
        assertNull(KeystoreCipher { jvmKey() }.open("txn-1:phone", a))
    }

    @Test fun `sealOrNull tolere null et un Keystore indisponible`() {
        val ok = KeystoreCipher { jvmKey() }
        assertNull(ok.sealOrNull("k", null))
        assertEquals("v", ok.open("k", ok.sealOrNull("k", "v")))
        val broken = KeystoreCipher { throw IllegalStateException("Keystore indisponible") }
        assertNull(broken.sealOrNull("k", "v"))
        assertNull(broken.open("k", "00112233445566778899aabb:ff"))
    }
}
