# Audit du 3 décembre 2026 (confidentialité) — réponse

Vérification de l'auditeur sur le commit `11c8027`, données fictives uniquement. Six constats, traités par le lot
`2.7.3-confidentialite-1203`. Les correctifs précèdent l'élargissement du pilote, comme demandé.

| # | Priorité | Constat | Correctif | Vérification |
|---|---|---|---|---|
| 1 | Haute | Listes agence / agent renvoyant empreintes de mots de passe et secrets MFA (`SELECT ag.*`, vues) | Colonnes explicites pour `distribution_agents` et `cardholders` ; filtre de sortie `omitSensitive` posé sur les quatre routeurs de distribution (retire en profondeur toute clé `password*`, `*secret*`, `mfa_*`, `pin`, `token`, `hash`, `id_number`, PAN… y compris sur les vues `distribution_network`, `agency_dashboard`, `agent_performance`, `bank_dashboard` dont le schéma n'est pas dans le dépôt) | `audit-1203-confidentialite.test.js` : liste agents sans `ag.*`, vue réseau avec colonnes piégées filtrées |
| 2 | Haute | `support_agent` lit un mot de passe SMTP en clair ; enregistrement des notifications sans chiffrement | `POST /notification-configs` chiffre les champs secrets à l'écriture (`secrets.encryptExtraParams`, refus 503 sans module) ; `GET /api-configs` et `GET /notification-configs` réservés à `super_admin` / `ops_admin` et `extra_params` masqués (`{configured,last4}`) ; test et envoi d'essai déchiffrent à la lecture ; `deploy.sh` chiffre les valeurs résiduelles à chaque déploiement (`encrypt-api-configs.js`) | tests : insertion chiffrée, liste masquée, 403 support |
| 3 | Haute | Secrets MFA en clair en base | `sealMfaSecret` / `openMfaSecret` (AES-256-GCM, `CONFIG_ENCRYPTION_KEY`, préfixe `enc:v1:`, clé distincte de la base) ; `verifyTotp` déchiffre ; enrôlement et remplacement écrivent chiffré ; migration 016 (colonnes 255) ; `scripts/encrypt-mfa-secrets.js` idempotent lancé par `deploy.sh` après les migrations ; purge met `mfa_secret` à NULL | tests : secret chiffré accepté, hérité accepté, illisible refusé, écriture chiffrée |
| 4 | Haute | Rejeu d'une requête du compte A avec le jeton du compte B (portails distribution / partenaires) ; Expo : refresh tardif restaurant une session après déconnexion | Portails agent, agency, bank, partners : rejeu seulement si le jeton rafraîchi porte le même `sub` + rôle **et** si aucune déconnexion / connexion n'est intervenue (époque de session) ; un refresh terminé après déconnexion n'installe pas de jeton. Expo `auth-client` : `authStore.epoch` incrémenté à chaque déconnexion ou changement d'identité ; refresh et rejeu abandonnés si l'époque a changé ; refresh renvoyant un autre utilisateur → session vidée | `test/auth-client.test.js` : 3 cas ajoutés (12 au total) ; portails : revue + build CI |
| 5 | Moyenne | Réponses opérateur journalisées intégralement | `config/redact.js` : format Winston global (clés sensibles, e-mails, téléphones, jetons Bearer, longues chaînes, troncature 2 000 car., erreurs) ; Airtel : `summarizeProviderResponse` (code, statut, message) à la place du corps brut ; rétention : journaux Docker bornés | tests : redact, résumé, logger réel |
| 6 | Moyenne | « Traitée » ne purge pas ; purge déléguée aux opérations sans trace | Effacement distinct : `POST /admin/account-deletion-requests/:id/purge` (ops, délai `ACCOUNT_PURGE_DELAY_DAYS` 30 j, forçage super_admin), anonymisation en transaction (marchand, utilisateurs, clés API, comptes bancaires, demande), statut `purged`, `purge_summary`, audit `ACCOUNT_DATA_PURGED` ; bouton « Effacer les données » dans le back-office ; `docs/DONNEES-PERSONNELLES.md` (inventaire, durées) | `lot4-account-deletion.test.js` : 2 cas ajoutés ; test du portail admin |

## Points hors code, toujours ouverts

- **Dépôt public et secret dans l'historique** : la rotation du mot de passe `cplus_user` doit être faite et prouvée
  (date de réinitialisation OVH, `backend/.env` modifié, journal de déploiement avec « connexion PostgreSQL OK »),
  puis le dépôt passé en privé. Procédure : `docs/LOT-0-SECRETS.md` § 1 et § 2.
- Chiffrement des disques, permissions de production, purge des sauvegardes, historique des accès : à documenter
  avec l'hébergeur (OVH) ; `scripts/check-backlog-hote.sh` couvre déjà la fraîcheur et la copie distante des sauvegardes.
- Anonymisation périodique des conversations de l'assistant et des leads : à outiller (`DONNEES-PERSONNELLES.md` § 6).

## Mise en production

1. Fusion puis déploiement automatique : la migration 016 élargit les colonnes MFA et ajoute les colonnes de purge ;
   `deploy.sh` chiffre ensuite les secrets MFA et de notification résiduels (`CONFIG_ENCRYPTION_KEY` obligatoire,
   déjà requise en production).
2. Aucune action utilisateur : les secrets TOTP existants restent valides (chiffrés en place), les sessions ne sont
   pas révoquées.
3. Après déploiement : `docker logs cplus-api-<couleur> --since 5m | grep -ci "secret MFA illisible"` doit renvoyer 0.
