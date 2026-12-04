/**
 * Lot 4 (audit 2026-11-02 mobile P0-2) — suppression de compte marchand.
 *
 *  - requestDeletion : enregistre la demande (une seule en attente par marchand), délai de rétractation
 *    RETRACT_DAYS, solde disponible mémorisé (à reverser avant exécution), e-mails marchand + opérations ;
 *  - cancelDeletion  : rétractation par le marchand tant que la demande est `pending` ;
 *  - process         : opérations C-Pay — `processed` désactive les utilisateurs du marchand, suspend le
 *    compte et révoque les sessions (fermeture) ; `rejected` conserve le compte.
 *  - purge           : audit 2026-12-03 (confidentialité, constat 6) — effacement distinct de la fermeture :
 *    anonymisation des données personnelles du marchand et de ses utilisateurs (identité, coordonnées,
 *    identifiants, clés API, comptes bancaires), traçée (statut `purged`, auteur, compteurs par table, audit
 *    ACCOUNT_DATA_PURGED). Ce qui est conservé et pour combien de temps : docs/DONNEES-PERSONNELLES.md.
 */
'use strict';

const { query, withTransaction } = require('../../config/database');
const logger = require('../../config/logger');

const RETRACT_DAYS = parseInt(process.env.ACCOUNT_DELETION_RETRACT_DAYS, 10) || 30;
// Délai minimal entre la fermeture (`processed`) et la purge : laisse le temps au reversement du solde et aux
// réclamations tardives. 0 = purge possible immédiatement (environnements de test).
const PURGE_DELAY_DAYS = process.env.ACCOUNT_PURGE_DELAY_DAYS === undefined ? 30 : (parseInt(process.env.ACCOUNT_PURGE_DELAY_DAYS, 10) || 0);
const OPS_EMAIL = () => process.env.ADMIN_ALERT_EMAIL || 'support@c-pay.global';

const sendMail = async (to, subject, html) => {
  try {
    const email = require('../notifications/email.service');
    await email.send({ to, subject, html });
  } catch (e) { logger.warn('account deletion: email failed', { to, subject, err: e.message }); }
};
const esc = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const fmtDate = (d) => new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });

const serialize = (r) => r && ({
  requestId: r.request_id, merchantId: r.merchant_id, status: r.status, reason: r.reason || null, channel: r.channel,
  requestedAt: r.requested_at, retractUntil: r.retract_until, cancelledAt: r.cancelled_at || null,
  processedAt: r.processed_at || null, note: r.note || null, balanceAtRequest: r.balance_at_request == null ? null : Number(r.balance_at_request),
  purgedAt: r.purged_at || null, purgeSummary: r.purge_summary || null,
  canCancel: r.status === 'pending',
  canPurge: r.status === 'processed' && !!r.processed_at && (Date.now() - new Date(r.processed_at).getTime()) >= PURGE_DELAY_DAYS * 86400000,
});

async function getPending(merchantId) {
  const r = await query(`SELECT * FROM account_deletion_requests WHERE merchant_id=$1 AND status='pending' ORDER BY requested_at DESC LIMIT 1`, [merchantId]);
  return r.rows[0] || null;
}

async function requestDeletion({ merchantId, userId, email, reason, channel = 'app', ip = null }) {
  const existing = await getPending(merchantId);
  if (existing) return { already: true, request: existing };
  const cash = require('../cash/cash.service');
  let balance = null;
  try { balance = (await cash.computeAvailableBalance(query, merchantId)).available; } catch (_) { /* solde indisponible : non bloquant */ }
  const m = await query(`SELECT business_name, email FROM merchants WHERE merchant_id=$1`, [merchantId]);
  const merchant = m.rows[0] || {};
  const r = await query(
    `INSERT INTO account_deletion_requests (merchant_id, user_id, email, reason, channel, retract_until, balance_at_request, ip_address)
     VALUES ($1,$2,$3,$4,$5, NOW() + ($6 || ' days')::interval, $7, $8) RETURNING *`,
    [merchantId, userId || null, email || merchant.email || null, reason ? String(reason).slice(0, 500) : null, channel, String(RETRACT_DAYS), balance, ip]
  );
  const req = r.rows[0];
  const to = email || merchant.email;
  if (to) {
    await sendMail(to, 'C-Pay — votre demande de suppression de compte',
      `<p>Bonjour ${esc(merchant.business_name || '')},</p>
       <p>Nous avons bien reçu votre demande de suppression de compte C-Pay le ${fmtDate(req.requested_at)}.</p>
       <p>Vous pouvez l'annuler depuis l'application (Profil → Confidentialité et données) ou en répondant à ce message
       jusqu'au <b>${fmtDate(req.retract_until)}</b>. Passé ce délai, vos accès seront désactivés et vos données personnelles
       supprimées, à l'exception de celles que la loi nous impose de conserver (transactions, pièces KYB).</p>
       ${balance != null && balance > 0 ? `<p>Votre solde disponible (${balance} XAF) doit être retiré avant la suppression : faites un retrait depuis la caisse.</p>` : ''}
       <p>Référence : <code>${req.request_id}</code></p>`);
  }
  await sendMail(OPS_EMAIL(), `Demande de suppression de compte — ${merchant.business_name || merchantId}`,
    `<p>Marchand <b>${esc(merchant.business_name || '')}</b> (${esc(merchantId)}) — utilisateur ${esc(email || userId || '')}</p>
     <p>Motif : ${esc(reason || '—')} · canal : ${esc(channel)} · solde disponible : ${balance == null ? 'n/d' : balance}</p>
     <p>Rétractation possible jusqu'au ${fmtDate(req.retract_until)}. Traitement : back-office → Marchands → Demandes de suppression.</p>`);
  logger.info('account deletion requested', { merchantId, requestId: req.request_id, channel });
  return { already: false, request: req };
}

async function cancelDeletion({ merchantId, userId }) {
  const r = await query(
    `UPDATE account_deletion_requests SET status='cancelled', cancelled_at=NOW(), note=COALESCE(note,'') || $2
      WHERE merchant_id=$1 AND status='pending' RETURNING *`,
    [merchantId, `annulée par l'utilisateur ${userId || ''} le ${new Date().toISOString()}`]
  );
  return r.rows[0] || null;
}

async function list({ status = 'pending', limit = 50, offset = 0 } = {}) {
  const params = [];
  let where = '1=1';
  if (status && status !== 'all') { params.push(status); where += ` AND d.status=$${params.length}`; }
  params.push(limit, offset);
  const r = await query(
    `SELECT d.*, m.business_name, m.country, m.currency, m.merchant_status
       FROM account_deletion_requests d LEFT JOIN merchants m ON m.merchant_id = d.merchant_id
      WHERE ${where} ORDER BY d.requested_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return r.rows.map((row) => ({ ...serialize(row), businessName: row.business_name, country: row.country, currency: row.currency, merchantStatus: row.merchant_status }));
}

/**
 * Traitement par les opérations : `processed` (compte fermé) ou `rejected` (demande refusée, compte conservé).
 * processed : utilisateurs désactivés, marchand suspendu, sessions révoquées — exécuté dans une transaction.
 */
async function processRequest({ requestId, status, note, adminId }) {
  if (!['processed', 'rejected'].includes(status)) throw Object.assign(new Error('status invalide'), { statusCode: 422, code: 'VALIDATION_ERROR' });
  const result = await withTransaction(async (client) => {
    const exec = (t, p) => client.query(t, p);
    const cur = await exec(`SELECT * FROM account_deletion_requests WHERE request_id=$1 FOR UPDATE`, [requestId]);
    const req = cur.rows[0];
    if (!req) return { error: { status: 404, body: { error: 'Demande introuvable', code: 'NOT_FOUND' } } };
    if (req.status !== 'pending') return { error: { status: 409, body: { error: `Demande déjà ${req.status}`, code: 'INVALID_STATUS', status: req.status } } };
    const upd = await exec(
      `UPDATE account_deletion_requests SET status=$2, processed_at=NOW(), processed_by=$3, note=$4 WHERE request_id=$1 RETURNING *`,
      [requestId, status, adminId || null, note ? String(note).slice(0, 1000) : null]);
    let users = [];
    if (status === 'processed') {
      const u = await exec(`UPDATE merchant_users SET is_active=FALSE, updated_at=NOW() WHERE merchant_id=$1 RETURNING user_id`, [req.merchant_id]);
      users = u.rows.map((x) => x.user_id);
      await exec(`UPDATE merchants SET merchant_status='suspended', updated_at=NOW() WHERE merchant_id=$1`, [req.merchant_id]);
    }
    return { request: upd.rows[0], users };
  });
  if (result.error) return result;
  if (status === 'processed') {
    try {
      const { revokeAll } = require('../../middleware/auth');
      for (const uid of result.users) await revokeAll('merchant', uid);
    } catch (e) { logger.warn('account deletion: revokeAll failed', { requestId, err: e.message }); }
    if (result.request.email) {
      await sendMail(result.request.email, 'C-Pay — compte supprimé',
        `<p>Votre compte C-Pay a été fermé le ${fmtDate(result.request.processed_at)} conformément à votre demande. Les données que la
         loi nous impose de conserver (historique des transactions, pièces d'identification) sont archivées puis supprimées à l'issue du délai légal.</p>`);
    }
  }
  logger.info('account deletion processed', { requestId, status, adminId });
  return { request: result.request };
}

/**
 * Purge (effacement) d'un compte fermé : anonymisation irréversible des données personnelles, en transaction.
 * Conservé (obligations légales, docs/DONNEES-PERSONNELLES.md) : transactions, règlements, transferts, journaux
 * d'audit, identifiants légaux de l'entreprise (RCCM / NIF, 5 ans) et la demande elle-même sans e-mail ni adresse IP.
 * Effacé / pseudonymisé : raison sociale affichée, e-mail et téléphone du marchand, wallet de caisse, webhook ;
 * utilisateurs (identité, e-mail, téléphone, mot de passe, MFA) ; clés API (révoquées, secrets effacés) ;
 * comptes bancaires (numéro, IBAN, intitulé).
 */
async function purgeRequest({ requestId, adminId, force = false }) {
  const result = await withTransaction(async (client) => {
    const exec = (t, p) => client.query(t, p);
    const cur = await exec(`SELECT * FROM account_deletion_requests WHERE request_id=$1 FOR UPDATE`, [requestId]);
    const req = cur.rows[0];
    if (!req) return { error: { status: 404, body: { error: 'Demande introuvable', code: 'NOT_FOUND' } } };
    if (req.status === 'purged') return { error: { status: 409, body: { error: 'Données déjà purgées', code: 'ALREADY_PURGED', purgedAt: req.purged_at } } };
    if (req.status !== 'processed') return { error: { status: 409, body: { error: `Purge impossible : demande ${req.status} (le compte doit d'abord être fermé)`, code: 'INVALID_STATUS', status: req.status } } };
    const ageMs = Date.now() - new Date(req.processed_at).getTime();
    if (!force && ageMs < PURGE_DELAY_DAYS * 86400000) {
      return { error: { status: 409, body: { error: `Purge possible ${PURGE_DELAY_DAYS} jours après la fermeture`, code: 'PURGE_DELAY', purgeableAt: new Date(new Date(req.processed_at).getTime() + PURGE_DELAY_DAYS * 86400000) } } };
    }
    const mid = req.merchant_id;
    const short = String(mid).replace(/-/g, '').slice(0, 8);
    const summary = {};
    const count = async (label, sql, params) => { const r = await exec(sql, params); summary[label] = r.rowCount || 0; };
    // merchants.email / phone et merchant_users.email / phone sont NOT NULL UNIQUE : valeurs pseudonymes dérivées de l'identifiant.
    await count('merchants', `UPDATE merchants SET business_name=$2, email='deleted-' || merchant_id || '@invalid.c-pay.global', phone='deleted-' || LEFT(merchant_id::text, 8),
        settlement_account=NULL, settlement_provider=NULL,
        cash_wallet_phone=NULL, cash_wallet_operator=NULL, cash_wallet_verified_at=NULL, webhook_url=NULL, webhook_secret=NULL,
        merchant_status='closed', updated_at=NOW() WHERE merchant_id=$1`, [mid, `Compte supprimé ${short}`]);
    await count('merchant_users', `UPDATE merchant_users SET email='deleted-' || user_id || '@invalid.c-pay.global', first_name='Supprimé', last_name=$2,
        phone='deleted-' || LEFT(user_id::text, 8), password_hash='!purged', mfa_enabled=FALSE, mfa_secret=NULL, mfa_pending_secret=NULL, is_active=FALSE, updated_at=NOW()
        WHERE merchant_id=$1`, [mid, short]);
    await count('merchant_api_keys', `UPDATE merchant_api_keys SET is_active=FALSE, api_secret=NULL, key_name='purged', updated_at=NOW() WHERE merchant_id=$1`, [mid]);
    await count('bank_accounts', `UPDATE bank_accounts SET account_number=RIGHT(account_number, 4), account_name='Supprimé', iban=NULL, status='removed', updated_at=NOW()
        WHERE owner_type='merchant' AND owner_id=$1`, [mid]);
    await count('account_deletion_requests', `UPDATE account_deletion_requests SET email=NULL, ip_address=NULL WHERE merchant_id=$1`, [mid]);
    const upd = await exec(`UPDATE account_deletion_requests SET status='purged', purged_at=NOW(), purged_by=$2, purge_summary=$3::jsonb WHERE request_id=$1 RETURNING *`,
      [requestId, adminId || null, JSON.stringify(summary)]);
    return { request: upd.rows[0], summary };
  });
  if (result.error) return result;
  logger.info('account deletion purged', { requestId, summary: result.summary, adminId });
  return { request: result.request, summary: result.summary };
}

module.exports = { requestDeletion, cancelDeletion, getPending, list, processRequest, purgeRequest, serialize, RETRACT_DAYS, PURGE_DELAY_DAYS };
