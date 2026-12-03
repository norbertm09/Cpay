-- Audit du 3 décembre 2026 (confidentialité) :
--  * constat 3 : les secrets TOTP sont désormais chiffrés (AES-256-GCM, CONFIG_ENCRYPTION_KEY, préfixe enc:v1:) ;
--    la valeur chiffrée dépasse 64 caractères — élargissement des colonnes. Les valeurs existantes sont chiffrées par
--    scripts/encrypt-mfa-secrets.js (lancé par deploy.sh après les migrations, idempotent).
--  * constat 6 : fermeture et effacement séparés — statut `purged`, horodatage, auteur et résumé de la purge
--    (compteurs par table, jamais de donnée personnelle) sur account_deletion_requests.
ALTER TABLE IF EXISTS merchant_users ALTER COLUMN mfa_secret TYPE VARCHAR(255);
ALTER TABLE IF EXISTS merchant_users ALTER COLUMN mfa_pending_secret TYPE VARCHAR(255);
ALTER TABLE IF EXISTS admin_users    ALTER COLUMN mfa_secret TYPE VARCHAR(255);
ALTER TABLE IF EXISTS admin_users    ALTER COLUMN mfa_pending_secret TYPE VARCHAR(255);
ALTER TABLE IF EXISTS cardholders    ALTER COLUMN mfa_secret TYPE VARCHAR(255);
ALTER TABLE IF EXISTS cardholders    ALTER COLUMN mfa_pending_secret TYPE VARCHAR(255);

ALTER TABLE IF EXISTS account_deletion_requests ADD COLUMN IF NOT EXISTS purged_at     TIMESTAMPTZ;
ALTER TABLE IF EXISTS account_deletion_requests ADD COLUMN IF NOT EXISTS purged_by     UUID;
ALTER TABLE IF EXISTS account_deletion_requests ADD COLUMN IF NOT EXISTS purge_summary JSONB;
ALTER TABLE IF EXISTS account_deletion_requests DROP CONSTRAINT IF EXISTS account_deletion_requests_status_check;
ALTER TABLE IF EXISTS account_deletion_requests ADD CONSTRAINT account_deletion_requests_status_check
  CHECK (status IN ('pending','cancelled','processed','rejected','purged'));
