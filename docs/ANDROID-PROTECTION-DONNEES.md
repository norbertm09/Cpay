# Android — protection des données pour l'ouverture en production contrôlée (4 décembre 2026)

Application marchande native (`android/`, package `global.cpay.app`, release 2.7.2 signée et publiée en test fermé).
Objectif de ce lot : qu'aucune donnée de caisse ou de client ne sorte de l'application par l'appareil lui-même —
capture d'écran, sauvegarde système, presse-papiers, journal `logcat`, base locale, terminal laissé ouvert au comptoir.
Rien ne change dans les contrats d'API ni dans le backend.

## 1. Ce qui est en place après ce lot

| Risque | Avant | Après |
|---|---|---|
| Capture d'écran, aperçu dans les applications récentes, diffusion d'écran | `FLAG_SECURE` posé à la main sur 4 écrans (connexion, 2FA, caisse marchande, reçu) ; porteur, inscription, appairage, changement de mot de passe sans | `AppLock` (callbacks d'activité de l'Application) pose `FLAG_SECURE` sur **toutes** les fenêtres des builds R8 (release, staging). Le build debug reste capturable pour la recette. |
| Terminal laissé ouvert, téléphone prêté | Biométrie demandée seulement au lancement à froid (Splash) ; une session restait ouverte tant que le process vivait | `LockActivity` redemande l'identité (biométrie de classe 3 ou code de l'appareil) après **5 min en arrière-plan** (app masquée, écran éteint) ou **10 min sans toucher l'écran**. « Réessayer » ou « Se déconnecter » ; Retour envoie l'app en arrière-plan. Même préférence « Déverrouillage biométrique » du profil (active par défaut ; ignorée si l'appareil n'a ni biométrie ni code). |
| Base locale Room (`cplus_db`) en clair : numéros de clients, codes d'autorisation, journal, solde | SQLite en clair dans le sandbox (lisible sur appareil rooté / débogable / extrait) | Champs personnels des transactions (`customerPhone`, `authCode`, `description`) et chaque valeur du cache JSON (résumé de caisse, première page du journal) scellés par `KeystoreCipher` (AES-256-GCM, clé non exportable du Keystore, alias `cpay_cache_v1`, clé de cache comme donnée authentifiée). Dates, type, statut, montant restent en clair (tri, purge J-1). Base passée en version 3 : l'ancien cache en clair est détruit à la mise à jour. |
| Sauvegarde cloud et transfert d'appareil à appareil | `allowBackup="false"` seulement — sur Android 12+, certains constructeurs transfèrent quand même les données de l'app vers le nouvel appareil | `data_extraction_rules.xml` : tout exclu de la sauvegarde cloud **et** du transfert (session chiffrée, cache, préférences). |
| Presse-papiers (lisible par l'app au premier plan, aperçu système Android 13+) | `setPrimaryClip` direct | `Clip.copy` : les coordonnées de virement sont marquées sensibles (aperçu masqué) et effacées après 60 s ; les liens de paiement (publics) restent copiables normalement. |
| `logcat` (lisible par tout outil USB) | Corps HTTP déjà exclus (lot 4) ; code HTTP de la connexion journalisé ; journaux de diagnostic conservés | Règle R8 `-assumenosideeffects` : `Log.v/d/i` supprimés des builds release et staging ; seuls `w/e` (incidents réseau, refresh refusé) subsistent. Journal du code HTTP de connexion retiré. |
| Clavier et autofill | Code 2FA sans autofill | Code 2FA et feuille de confirmation forte (TOTP / mot de passe) sans autofill ni apprentissage personnalisé du clavier (`flagNoPersonalizedLearning`). |

Fichiers : `common/KeystoreCipher.kt` (extrait de `SecureStore`, qui lui délègue), `common/LockPolicy.kt` (règles pures),
`common/AppLock.kt`, `common/LockActivity.kt` + `layout/activity_lock.xml`, `common/ui/Clip.kt`, `db/CacheManager.kt`,
`db/AppDatabase.kt` (v3), `res/xml/data_extraction_rules.xml`, `AndroidManifest.xml`, `proguard-rules.pro`.
Tests JVM (`:app:testDebugUnitTest`) : `KeystoreCipherTest`, `LockPolicyTest`, `CacheManagerSealTest`, `SecureStoreTest`
inchangé.

## 2. Recette avant diffusion (build `staging` puis release)

1. **Captures** : sur tout écran (caisse, journal, profil, appairage, reçu), la capture d'écran est refusée et l'aperçu des
   applications récentes est vide. En debug, les captures fonctionnent.
2. **Verrou** : se connecter, mettre l'app en arrière-plan ; revenir avant 5 min → pas de demande ; après 5 min → écran
   « Session verrouillée », l'identité confirmée ramène exactement à l'écran quitté (une feuille ouverte reste ouverte).
   Laisser l'app ouverte sans toucher 10 min → même écran. « Se déconnecter » → écran de connexion, cache purgé. Bouton
   Retour sur le verrou → l'app passe en arrière-plan. Désactiver « Déverrouillage biométrique » dans Profil → plus de
   verrou. Appareil sans code ni biométrie → pas de verrou (comme au lancement).
3. **Cache** : après consultation du journal, `adb shell run-as global.cpay.app.staging sqlite3 databases/cplus_db
   "select customerPhone, authCode from transactions limit 3"` (build staging, appareil de recette) ne montre que des
   valeurs `hex:hex` ; la mise à jour depuis 2.7.2 repart avec un cache vide (pas de plantage).
4. **Presse-papiers** : copier les instructions de virement → sur Android 13+, l'aperçu système affiche « contenu
   sensible » ; 60 s plus tard le presse-papiers est vide. Copier un lien de paiement → aperçu normal.
5. **Transfert** : assistant de migration vers un nouvel appareil (ou `adb backup`) → l'app est réinstallée sans session
   ni cache.
6. **logcat** (release/staging) : aucune ligne `CPay-Auth`/`CPay-StepUp` de niveau D/I pendant une connexion et un
   encaissement.

## 3. Ce qui n'est pas fait, et pourquoi

- **Épinglage de certificat (pinning)** : la configuration réseau n'accepte déjà pas les autorités installées par
  l'utilisateur (comportement Android 7+ par défaut) et impose HTTPS. Épingler les racines Let's Encrypt protégerait
  contre une autorité publique compromise, au prix d'une application inutilisable si le certificat de `api.c-pay.global`
  change d'autorité avant une mise à jour. À décider avec l'exploitation ; non activé.
- **Détection d'appareil rooté / Play Integrity** : la détection locale est contournable (retirée au lot P2 pour cette
  raison). La voie sérieuse est l'API Play Integrity vérifiée côté backend (jeton par session) : lot à part, avec
  compte Play et quota.
- **Clé Keystore exigeant un appareil déverrouillé** (`setUnlockedDeviceRequired`) : des versions d'Android 9/10 lèvent
  des erreurs Keystore juste après le déverrouillage ; le gain (données illisibles écran verrouillé) ne vaut pas le
  risque de déconnexions intempestives sur le parc du pilote.
- **Application Expo (iOS)** : hors périmètre de ce lot (elle sert l'App Store) ; la session y est déjà dans
  `expo-secure-store`, sans cache local.

## 4. Pour l'exploitation

- La préférence « Déverrouillage biométrique » gouverne désormais aussi le verrou de retour ; son libellé dans Profil
  l'indique. Un marchand qui la désactive garde la protection par le verrou de l'appareil uniquement.
- Les délais (5 min / 10 min) sont des constantes de `LockPolicy` ; les changer est une mise à jour d'application.
- Une mise à jour de l'app vers cette version vide le cache local (journal hors ligne J/J-1) une fois ; il se reconstitue
  à la première synchronisation.
