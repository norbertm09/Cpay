'use strict';
// Lot 4 (audit 2026-11-02 mobile P0-2) — suppression de compte marchand : routes marchand (handlers réels,
// auth simulée), service et routes admin (JWT réel) sur PostgreSQL (PGlite). E-mails et audit simulés.
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { PGlite } = require('@electric-sql/pglite');
let mockPg;
const sql = async (...args) => { const r = await mockPg.query(...args); return { ...r, rowCount: r.affectedRows ?? r.rows.length }; };
jest.mock('../config/database', () => ({
  query: (...args) => sql(...args),
  withTransaction: fn => mockPg.transaction(tx => fn({ query: async (...args) => { const r = await tx.query(...args); return { ...r, rowCount: r.affectedRows ?? r.rows.length }; } })),
  pool: { query: (...args) => sql(...args) },
}));
jest.mock('../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockAudit = jest.fn().mockResolvedValue(undefined);
jest.mock('../middleware/pci.middleware', () => ({ auditLog: (...a) => mockAudit(...a) }));
const mockMail = jest.fn().mockResolvedValue({ success: true });
jest.mock('../services/notifications/email.service', () => ({ send: (...a) => mockMail(...a) }));
const mockRevoke = jest.fn().mockResolvedValue(undefined);
jest.mock('../middleware/auth', () => {
  const real = jest.requireActual('../middleware/auth');
  return { ...real, merchantAuth: (req, res, next) => next(), revokeAll: (...a) => mockRevoke(...a), verifyTotp: jest.fn() };
});
jest.mock('../services/mobilemoney/mobilemoney.router', () => ({ getProvider: () => null, getConfig: async () => null, sendPayout: jest.fn(), PROVIDERS: {} }));

const merchantRouter = require('../routes/merchant.routes');
const cash = require('../services/cash/cash.service');
const svc = require('../services/account/deletion.service');

const M = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const first = async (...a) => (await sql(...a)).rows[0];
beforeAll(async () => {
  mockPg = new PGlite();
  await mockPg.exec(`
    CREATE TABLE merchants(merchant_id uuid PRIMARY KEY, country text, currency text DEFAULT 'XAF', business_name text, email text, phone text, merchant_status text DEFAULT 'active', kyb_level int DEFAULT 2,
      settlement_account text, settlement_provider text, cash_wallet_phone text, cash_wallet_operator text, cash_wallet_verified_at timestamptz, webhook_url text, webhook_secret text, rccm text, updated_at timestamptz);
    CREATE TABLE merchant_users(user_id uuid PRIMARY KEY, merchant_id uuid, email text, phone text, first_name text, last_name text, password_hash text, mfa_enabled boolean DEFAULT false, mfa_secret text, mfa_pending_secret text, role text DEFAULT 'owner', is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE merchant_api_keys(key_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid, key_name text, api_key text, api_secret text, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE bank_accounts(account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_type text, owner_id uuid, account_number text, account_name text, iban text, status text DEFAULT 'verified', updated_at timestamptz);
    CREATE TABLE transactions(transaction_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid, type text, amount numeric, currency text DEFAULT 'XAF', status text, net_amount numeric, fee_amount numeric, settlement_batch_id uuid, settlement_status text);
    CREATE TABLE merchant_transfers(transfer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), merchant_id uuid, direction text, status text, amount numeric, currency text DEFAULT 'XAF');
    CREATE TABLE settlement_batches(merchant_id uuid, currency text, total_net numeric);
  `);
  await mockPg.exec(require('fs').readFileSync(require('path').join(__dirname, '../../database/014_account_deletion_requests.sql'), 'utf8'));
  await mockPg.exec(require('fs').readFileSync(require('path').join(__dirname, '../../database/016_confidentialite_1203.sql'), 'utf8')); // purge (audit 2026-12-03)
}, 60000);
afterAll(async () => { await mockPg.close(); });
beforeEach(async () => {
  jest.clearAllMocks();
  await mockPg.exec('TRUNCATE merchants, merchant_users, merchant_api_keys, bank_accounts, transactions, merchant_transfers, settlement_batches, account_deletion_requests');
  await sql(`INSERT INTO merchants(merchant_id,country,business_name,email,phone,rccm,cash_wallet_phone,webhook_url,webhook_secret) VALUES($1,'CG','Boutique Pilote','owner@example.test','+242061234567','CG-BZV-2024-B-1234','+242061234567','https://shop.example/hook','whsec')`, [M]);
  await sql(`INSERT INTO merchant_users(user_id,merchant_id,email,phone,first_name,last_name,password_hash,mfa_enabled,mfa_secret,role) VALUES($1,$2,'owner@example.test','+242061234567','Jean','Moukala','empreinte-de-test',true,'SECRETTOTPDETEST','owner')`, [U, M]);
  await sql(`INSERT INTO merchant_api_keys(merchant_id,key_name,api_key,api_secret) VALUES($1,'caisse','cle-de-test-1234','secret-de-test')`, [M]);
  await sql(`INSERT INTO bank_accounts(owner_type,owner_id,account_number,account_name,iban) VALUES('merchant',$1,'30001234567890','Boutique Pilote SARL','CG39300012345678901234567')`, [M]);
  await sql(`INSERT INTO transactions(merchant_id,type,amount,status,net_amount,fee_amount) VALUES($1,'collect',10000,'authorized',9850,150)`, [M]);
  jest.spyOn(cash, 'verifyStepUp').mockResolvedValue({ ok: true });
});
const handler = (path, method) => { const l = merchantRouter.stack.find((x) => x.route && x.route.path === path && x.route.methods[method]); return l.route.stack[l.route.stack.length - 1].handle; };
const mkRes = () => { const res = { statusCode: 200, body: null }; res.status = (c) => { res.statusCode = c; return res; }; res.json = (b) => { res.body = b; return res; }; return res; };
const mkReq = (over = {}) => ({ body: {}, params: {}, query: {}, headers: { 'x-app-platform': 'android' }, ip: '127.0.0.1', user: { merchantId: M, sub: U, role: 'owner' }, ...over });

describe('marchand : POST / GET / DELETE /account/deletion-request', () => {
  test('propriétaire + step-up → 201, délai de rétractation 30 j, solde mémorisé, e-mails marchand et opérations', async () => {
    const res = mkRes();
    await handler('/account/deletion-request', 'post')(mkReq({ body: { reason: 'Fermeture de la boutique', confirm: { password: 'x' } } }), res);
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', canCancel: true, retractDays: 30, reason: 'Fermeture de la boutique', balanceAtRequest: 9850 });
    const row = await first('SELECT * FROM account_deletion_requests WHERE merchant_id=$1', [M]);
    expect(row.channel).toBe('app');
    const days = (new Date(row.retract_until) - new Date(row.requested_at)) / 86400000;
    expect(Math.round(days)).toBe(30);
    expect(mockMail).toHaveBeenCalledTimes(2);
    expect(mockMail.mock.calls.map((c) => c[0].to).sort()).toEqual(['owner@example.test', 'support@c-pay.global']);
    const g = mkRes(); await handler('/account/deletion-request', 'get')(mkReq(), g);
    expect(g.body.request).toMatchObject({ status: 'pending' });
    expect(g.body.deletionUrl).toBe('https://c-pay.global/legal/suppression-compte.html');
  });
  test('seconde demande → 200 « déjà en attente » (une seule demande pending par marchand)', async () => {
    await handler('/account/deletion-request', 'post')(mkReq({ body: { confirm: {} } }), mkRes());
    const res = mkRes(); await handler('/account/deletion-request', 'post')(mkReq({ body: { confirm: {} } }), res);
    expect(res.statusCode).toBe(200); expect(res.body.message).toMatch(/déjà en attente/);
    expect((await first('SELECT count(*)::int AS n FROM account_deletion_requests')).n).toBe(1);
  });
  test('rôle non propriétaire → 403 ; step-up refusé → 428 sans écriture', async () => {
    const r1 = mkRes(); await handler('/account/deletion-request', 'post')(mkReq({ user: { merchantId: M, sub: U, role: 'cashier' } }), r1);
    expect(r1.statusCode).toBe(403); expect(r1.body.code).toBe('INSUFFICIENT_ROLE');
    cash.verifyStepUp.mockResolvedValue({ ok: false, status: 428, body: { error: 'Confirmation requise', code: 'STEP_UP_REQUIRED', methods: ['password'] } });
    const r2 = mkRes(); await handler('/account/deletion-request', 'post')(mkReq({ body: {} }), r2);
    expect(r2.statusCode).toBe(428);
    expect((await first('SELECT count(*)::int AS n FROM account_deletion_requests')).n).toBe(0);
  });
  test('rétractation : DELETE → cancelled ; second DELETE → 404 ; une nouvelle demande redevient possible', async () => {
    await handler('/account/deletion-request', 'post')(mkReq({ body: { confirm: {} } }), mkRes());
    const d = mkRes(); await handler('/account/deletion-request', 'delete')(mkReq(), d);
    expect(d.statusCode).toBe(200); expect(d.body.status).toBe('cancelled');
    const d2 = mkRes(); await handler('/account/deletion-request', 'delete')(mkReq(), d2);
    expect(d2.statusCode).toBe(404);
    const g = mkRes(); await handler('/account/deletion-request', 'get')(mkReq(), g);
    expect(g.body.request).toBeNull();
    const again = mkRes(); await handler('/account/deletion-request', 'post')(mkReq({ body: { confirm: {} } }), again);
    expect(again.statusCode).toBe(201);
  });
});

describe('admin : liste et traitement des demandes', () => {
  const secret = process.env.JWT_SECRET || 'dev_secret_change_in_production';
  const token = (claims) => jwt.sign(claims, secret, { expiresIn: 600, issuer: process.env.JWT_ISSUER || 'api.c-pay.global', audience: process.env.JWT_AUDIENCE || 'c-pay' });
  const ops = token({ type: 'admin', sub: ADMIN, role: 'ops_admin' });
  let app;
  beforeAll(() => { app = express(); app.use(express.json()); app.use('/api/v1/admin', require('../routes/admin.routes')); });
  test('liste pending puis processed : utilisateurs désactivés, marchand suspendu, sessions révoquées, audit, e-mail', async () => {
    const { request: req } = await svc.requestDeletion({ merchantId: M, userId: U, email: 'owner@example.test', reason: 'test', channel: 'web' });
    const l = await request(app).get('/api/v1/admin/account-deletion-requests').set('Authorization', `Bearer ${ops}`);
    expect(l.status).toBe(200); expect(l.body.data).toHaveLength(1);
    expect(l.body.data[0]).toMatchObject({ requestId: req.request_id, status: 'pending', businessName: 'Boutique Pilote', channel: 'web' });
    mockMail.mockClear();
    const p = await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'processed', note: 'solde reversé le 09/11' });
    expect(p.status).toBe(200); expect(p.body).toMatchObject({ success: true, status: 'processed', note: 'solde reversé le 09/11' });
    expect((await first('SELECT is_active FROM merchant_users WHERE user_id=$1', [U])).is_active).toBe(false);
    expect((await first('SELECT merchant_status FROM merchants WHERE merchant_id=$1', [M])).merchant_status).toBe('suspended');
    expect(mockRevoke).toHaveBeenCalledWith('merchant', U);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'ACCOUNT_DELETION_PROCESSED' }));
    expect(mockMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.test', subject: expect.stringMatching(/compte supprimé/) }));
    // rejeu → 409
    const again = await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'processed' });
    expect(again.status).toBe(409);
  });
  test('refus : note obligatoire, compte conservé ; support_agent → 403 ; statut inconnu → 422', async () => {
    const { request: req } = await svc.requestDeletion({ merchantId: M, userId: U, email: 'owner@example.test' });
    expect((await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'rejected' })).status).toBe(422);
    expect((await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'deleted' })).status).toBe(422);
    const r = await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'rejected', note: 'Solde non nul' });
    expect(r.status).toBe(200); expect(r.body.status).toBe('rejected');
    expect((await first('SELECT is_active FROM merchant_users WHERE user_id=$1', [U])).is_active).toBe(true);
    expect((await first('SELECT merchant_status FROM merchants WHERE merchant_id=$1', [M])).merchant_status).toBe('active');
    const sa = token({ type: 'admin', sub: ADMIN, role: 'support_agent' });
    expect((await request(app).get('/api/v1/admin/account-deletion-requests').set('Authorization', `Bearer ${sa}`)).status).toBe(403);
  });
  test('la migration 014 est rejouable et impose une seule demande pending par marchand', async () => {
    await mockPg.exec(require('fs').readFileSync(require('path').join(__dirname, '../../database/014_account_deletion_requests.sql'), 'utf8'));
    await svc.requestDeletion({ merchantId: M, userId: U });
    await expect(sql(`INSERT INTO account_deletion_requests(merchant_id, retract_until) VALUES($1, NOW())`, [M])).rejects.toThrow(/idx_adr_one_pending|duplicate/);
  });
});

// ─── Audit 2026-12-03 (confidentialité, constat 6) : effacement distinct de la fermeture ───
describe('admin : purge (anonymisation) après fermeture', () => {
  const secret = process.env.JWT_SECRET || 'dev_secret_change_in_production';
  const token = (claims) => jwt.sign(claims, secret, { expiresIn: 600, issuer: process.env.JWT_ISSUER || 'api.c-pay.global', audience: process.env.JWT_AUDIENCE || 'c-pay' });
  const ops = token({ type: 'admin', sub: ADMIN, role: 'ops_admin' });
  const superAdmin = token({ type: 'admin', sub: ADMIN, role: 'super_admin' });
  let app;
  beforeAll(() => { app = express(); app.use(express.json()); app.use('/api/v1/admin', require('../routes/admin.routes')); });
  const purge = (id, tok = ops, body = {}) => request(app).post(`/api/v1/admin/account-deletion-requests/${id}/purge`).set('Authorization', `Bearer ${tok}`).send(body);

  test('refusée tant que la demande n’est pas fermée, puis pendant le délai ; forçable par super_admin', async () => {
    const { request: req } = await svc.requestDeletion({ merchantId: M, userId: U, email: 'owner@example.test' });
    expect((await purge(req.request_id)).status).toBe(409);
    await request(app).patch(`/api/v1/admin/account-deletion-requests/${req.request_id}`).set('Authorization', `Bearer ${ops}`).send({ status: 'processed' });
    const tooEarly = await purge(req.request_id);
    expect(tooEarly.status).toBe(409); expect(tooEarly.body.code).toBe('PURGE_DELAY');
    expect((await purge(req.request_id, ops, { force: true })).status).toBe(409);          // ops_admin ne force pas
    const forced = await purge(req.request_id, superAdmin, { force: true });
    expect(forced.status).toBe(200); expect(forced.body.status).toBe('purged');
    expect(forced.body.purgeSummary).toMatchObject({ merchants: 1, merchant_users: 1, merchant_api_keys: 1, bank_accounts: 1 });
    expect((await purge(req.request_id, superAdmin, { force: true })).body.code).toBe('ALREADY_PURGED');
  });

  test('anonymisation effective : identité, coordonnées, MFA, clés API, IBAN effacés ; transactions et RCCM conservés ; audit tracé', async () => {
    const { request: req } = await svc.requestDeletion({ merchantId: M, userId: U, email: 'owner@example.test', ip: '10.0.0.1' });
    await sql(`UPDATE account_deletion_requests SET status='processed', processed_at=NOW() - interval '40 days' WHERE request_id=$1`, [req.request_id]);
    const r = await purge(req.request_id);
    expect(r.status).toBe(200);
    const m = await first('SELECT * FROM merchants WHERE merchant_id=$1', [M]);
    expect(m.business_name).toMatch(/^Compte supprimé /); expect(m.email).toMatch(/^deleted-.*@invalid\.c-pay\.global$/); expect(m.phone).toMatch(/^deleted-/);
    expect(m.cash_wallet_phone).toBeNull(); expect(m.webhook_url).toBeNull(); expect(m.webhook_secret).toBeNull(); expect(m.merchant_status).toBe('closed');
    expect(m.rccm).toBe('CG-BZV-2024-B-1234');
    const u = await first('SELECT * FROM merchant_users WHERE user_id=$1', [U]);
    expect(u.email).toBe(`deleted-${U}@invalid.c-pay.global`); expect(u.first_name).toBe('Supprimé'); expect(u.password_hash).toBe('!purged');
    expect(u.mfa_secret).toBeNull(); expect(u.mfa_enabled).toBe(false); expect(u.is_active).toBe(false);
    const k = await first('SELECT * FROM merchant_api_keys WHERE merchant_id=$1', [M]);
    expect(k.is_active).toBe(false); expect(k.api_secret).toBeNull();
    const b = await first('SELECT * FROM bank_accounts WHERE owner_id=$1', [M]);
    expect(b.account_number).toBe('7890'); expect(b.iban).toBeNull(); expect(b.status).toBe('removed');
    const d = await first('SELECT * FROM account_deletion_requests WHERE request_id=$1', [req.request_id]);
    expect(d.status).toBe('purged'); expect(d.email).toBeNull(); expect(d.ip_address).toBeNull(); expect(d.purged_at).toBeTruthy(); expect(d.purge_summary.merchant_users).toBe(1);
    expect((await first('SELECT count(*)::int AS n FROM transactions WHERE merchant_id=$1', [M])).n).toBe(1);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'ACCOUNT_DATA_PURGED', entityId: M }));
    const l = await request(app).get('/api/v1/admin/account-deletion-requests?status=purged').set('Authorization', `Bearer ${ops}`);
    expect(l.body.data.map((x) => x.requestId)).toContain(req.request_id);
    expect((await request(app).post(`/api/v1/admin/account-deletion-requests/${req.request_id}/purge`).set('Authorization', `Bearer ${token({ type: 'admin', sub: ADMIN, role: 'support_agent' })}`)).status).toBe(403);
  });
});
