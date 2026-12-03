# Données personnelles : inventaire, conservation, effacement

Audit du 3 décembre 2026 (confidentialité), constat 6 : la fermeture d'un compte (`processed`) et l'effacement de ses
données (`purged`) sont deux opérations distinctes, toutes deux tracées. Ce document fixe ce qui est effacé, ce qui est
conservé, pour combien de temps, et comment vérifier.

## 1. Cycle de vie d'un compte marchand

| Étape | Déclencheur | Effet | Trace |
|---|---|---|---|
| Demande | marchand (application, portail, support) | `account_deletion_requests.status = pending`, délai de rétractation `ACCOUNT_DELETION_RETRACT_DAYS` (30 j) | ligne de demande, e-mails marchand et opérations |
| Rétractation | marchand, pendant le délai | `cancelled` | idem |
| Fermeture | opérations (`PATCH /admin/account-deletion-requests/:id`, status `processed`) | utilisateurs désactivés, marchand `suspended`, sessions révoquées. **Aucune donnée effacée.** | audit `ACCOUNT_DELETION_PROCESSED` |
| Effacement | opérations (`POST /admin/account-deletion-requests/:id/purge`), au plus tôt `ACCOUNT_PURGE_DELAY_DAYS` (30 j) après la fermeture ; `super_admin` peut forcer (`force: true`) | anonymisation irréversible (§ 2), marchand `closed`, demande `purged` avec `purged_at`, `purged_by`, `purge_summary` (compteurs par table) | audit `ACCOUNT_DATA_PURGED` |

Le délai entre fermeture et effacement laisse le temps au reversement du solde et aux réclamations tardives. Le
back-office (Marchands → Demandes de suppression) propose « Effacer les données » dès que le délai est écoulé.

## 2. Ce que l'effacement modifie

| Table | Effacé / pseudonymisé | Conservé |
|---|---|---|
| `merchants` | raison sociale (`Compte supprimé <id8>`), e-mail et téléphone (valeurs pseudonymes dérivées de l'identifiant, colonnes NOT NULL UNIQUE), compte de règlement, wallet de caisse, webhook et son secret ; statut `closed` | identifiant, pays, devise, **RCCM / NIF** (identifiants légaux de l'entreprise, 5 ans), niveau et statut KYB, dates |
| `merchant_users` | e-mail (`deleted-<user_id>@invalid.c-pay.global`), prénom / nom, téléphone, empreinte de mot de passe (`!purged`), secrets MFA ; `is_active = false` | identifiant, rôle, dates |
| `merchant_api_keys` | secret d'API, nom de clé ; `is_active = false` | identifiant de clé (jointures d'audit) |
| `bank_accounts` (owner merchant) | numéro de compte (4 derniers chiffres seulement), IBAN, intitulé ; statut `removed` | établissement, dates |
| `account_deletion_requests` | e-mail de contact, adresse IP | motif, canal, dates, note interne, résumé de purge |

**Conservé tel quel** (obligations légales, cf. page `/legal/suppression-compte.html`) : `transactions`,
`settlement_batches`, `merchant_transfers`, `bank_transfers`, `card_transactions`, `webhook_events`, `pci_audit_logs`.
Ces lignes ne portent que l'identifiant du marchand, devenu pseudonyme après la purge.

## 3. Durées de conservation

| Donnée | Durée | Base |
|---|---|---|
| Historique des transactions, règlements, retraits, transferts | 10 ans à compter de l'opération | obligations comptables et LCB-FT (CEMAC, législation congolaise) |
| Identifiants légaux de l'entreprise (RCCM, NIF), justificatifs KYB | 5 ans après la clôture | KYB / LCB-FT |
| Journaux de sécurité (`pci_audit_logs`, journaux applicatifs) | 12 mois | sécurité ; journaux conteneurs bornés à 5 × 20 Mo (`/etc/docker/daemon.json`) |
| Réclamations et litiges | jusqu'à clôture, puis 5 ans | preuve |
| Sauvegardes chiffrées de la base | 30 jours (`BACKUP_RETENTION_DAYS`), locales et distantes | continuité ; une purge est donc effective dans les sauvegardes au plus tard 30 jours après |
| Conversations de l'assistant, leads | 12 mois puis anonymisation (à outiller) | relation commerciale |

## 4. Données hors base

- **Journaux applicatifs** : depuis l'audit, le logger masque les clés sensibles, e-mails, téléphones, jetons et
  chaînes longues (`backend/src/config/redact.js`) ; les réponses opérateur sont résumées (code, statut, message).
  Les journaux sont bornés par Docker et lisibles seulement par root / `deploy` sur l'hôte.
- **Sauvegardes** : chiffrées (`age`), rotation 30 jours, copie distante exigée en production (`BACKUP_REMOTE`).
- **Supervision** : Prometheus ne porte que des agrégats ; Alertmanager envoie des identifiants d'ordre, jamais de
  donnée client.

## 5. Vérification

- Jeu de tests : `backend/src/tests/lot4-account-deletion.test.js` (purge : refus avant fermeture et pendant le délai,
  forçage super_admin, anonymisation effective table par table, conservation des transactions et du RCCM, audit).
- Sur une base : `SELECT status, purged_at, purge_summary FROM account_deletion_requests WHERE status='purged'` ;
  `SELECT business_name, email FROM merchants WHERE merchant_status='closed'` doit ne montrer que des pseudonymes.
- Audit : `SELECT * FROM pci_audit_logs WHERE event_type='ACCOUNT_DATA_PURGED'`.

## 6. Reste à outiller

- Anonymisation périodique des conversations de l'assistant et des leads (12 mois).
- Purge automatique des justificatifs KYB 5 ans après la clôture (stockage de fichiers à inventorier).
- Chiffrement des disques du VPS, permissions de production et historique des accès : à documenter côté hébergeur
  (constats « non vérifiés » de l'audit).
