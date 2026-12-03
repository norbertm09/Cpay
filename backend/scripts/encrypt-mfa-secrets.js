#!/usr/bin/env node
/**
 * Audit du 3 décembre 2026 (confidentialité, constat 3) — chiffrement des secrets TOTP stockés en clair.
 *
 * Colonnes mfa_secret / mfa_pending_secret de merchant_users, admin_users, cardholders : toute valeur non préfixée
 * enc:v1: est chiffrée (AES-256-GCM, CONFIG_ENCRYPTION_KEY — clé distincte de la base). Idempotent ; lancé par
 * scripts/deploy.sh après les migrations. Aucun secret n'est affiché.
 *
 *   node scripts/encrypt-mfa-secrets.js [--dry-run]
 */
'use strict';
require('dotenv').config({ quiet: true });
const secrets = require('../src/config/secrets');

const dryRun = process.argv.includes('--dry-run') || process.argv.includes('-n');
const TABLES = [
  { table: 'merchant_users', id: 'user_id' },
  { table: 'admin_users', id: 'admin_id' },
  { table: 'cardholders', id: 'cardholder_id' },
];
const COLS = ['mfa_secret', 'mfa_pending_secret'];

const main = async () => {
  if (!secrets._loadKey()) {
    console.error('CONFIG_ENCRYPTION_KEY manquante (32 octets : 64 hex ou 44 base64). Abandon.');
    process.exit(2);
  }
  const { query, pool } = require('../src/config/database');
  let total = 0;
  for (const { table, id } of TABLES) {
    for (const col of COLS) {
      const exists = await query(`SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`, [table, col]);
      if (!exists.rows.length) continue;
      const r = await query(`SELECT ${id} AS id, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL AND ${col} <> '' AND ${col} NOT LIKE 'enc:v1:%'`);
      if (!r.rows.length) { console.log(`= ${table}.${col} : rien à chiffrer`); continue; }
      console.log(`${dryRun ? '~' : '+'} ${table}.${col} : ${r.rows.length} valeur(s)`);
      total += r.rows.length;
      if (dryRun) continue;
      for (const row of r.rows) {
        await query(`UPDATE ${table} SET ${col}=$1 WHERE ${id}=$2 AND ${col}=$3`, [secrets.encrypt(row.v), row.id, row.v]);
      }
    }
  }
  console.log(`${dryRun ? '[dry-run] ' : ''}${total} secret(s) MFA ${dryRun ? 'à chiffrer' : 'chiffré(s)'}.`);
  await pool.end().catch(() => {});
};

main().catch((err) => { console.error('encrypt-mfa-secrets:', err.message); process.exit(1); });
