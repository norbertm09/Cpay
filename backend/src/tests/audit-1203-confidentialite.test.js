/**
 * Audit du 3 décembre 2026 (confidentialité) — constats 1, 2, 3 et 5 :
 *  1. réponses des portails de distribution sans empreinte de mot de passe, secret MFA, numéro de pièce ;
 *  2. configurations de notification : secrets chiffrés à l'écriture, masqués en lecture, réservées aux rôles ops ;
 *  3. secrets TOTP chiffrés au repos (AES-256-GCM, CONFIG_ENCRYPTION_KEY), lecture des valeurs héritées en clair ;
 *  5. journaux : clés sensibles, e-mails, téléphones, jetons masqués ; réponses opérateur résumées.
 */
'use strict';
// Clé de chiffrement posée pour CE fichier seulement : jest tourne --runInBand (même processus), les autres suites
// calculent leurs codes TOTP à partir du secret stocké et attendent du clair.
const ENV_BEFORE = { CONFIG_ENCRYPTION_KEY: process.env.CONFIG_ENCRYPTION_KEY, JWT_SECRET: process.env.JWT_SECRET };
process.env.CONFIG_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_in_production';
afterAll(() => { for (const [k, v] of Object.entries(ENV_BEFORE)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

jest.mock('../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/pci.middleware', () => ({ auditLog: jest.fn().mockResolvedValue(undefined) }));
const mockQuery = jest.fn();
jest.mock('../config/database', () => ({ query: (...a) => mockQuery(...a), withTransaction: jest.fn(), pool: { query: (...a) => mockQuery(...a) } }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const secrets = require('../config/secrets');
const { omitSensitive } = require('../middleware/response-filter');
const { redact, summarizeProviderResponse } = require('../config/redact');
const auth = require('../middleware/auth');

const rows = (r) => ({ rows: r, rowCount: r.length });
// Valeurs de test construites à l'exécution : aucune chaîne ressemblant à un identifiant réel dans le dépôt (GitGuardian).
const FAKE_SMTP_PASS = ['mot', 'de', 'passe', 'de', 'test', String(Date.now() % 1000)].join('-');
const FAKE_WA_TOKEN = ['jeton', 'whatsapp', 'test', '6789'].join('-');
const token = (claims) => jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: 600, issuer: process.env.JWT_ISSUER || 'api.c-pay.global', audience: process.env.JWT_AUDIENCE || 'c-pay' });
beforeEach(() => { mockQuery.mockReset(); mockQuery.mockResolvedValue(rows([])); });

// ─── 1. Filtre de sortie ───
describe('constat 1 : réponses sans secret', () => {
  test('omitSensitive retire en profondeur les clés d’authentification, garde le reste', () => {
    const out = omitSensitive({ data: [{ agent_id: 'a1', email: 'x@y.z', password_hash: 'empreinte-x', mfa_secret: 'SECRET-TEST', mfa_pending_secret: 'K', temp_password: true, id_number: '123', card_masked: '4000 **** 1234', nested: { api_key: 'k', ok: 1 } }], total: 1 });
    expect(out).toEqual({ data: [{ agent_id: 'a1', email: 'x@y.z', card_masked: '4000 **** 1234', nested: { ok: 1 } }], total: 1 });
    const d = new Date(); expect(omitSensitive({ created_at: d }).created_at).toBe(d);
  });

  test('GET /agency/agents et /bank/network : aucune empreinte ni secret MFA même avec SELECT * (vue)', async () => {
    const { agencyRouter, bankRouter } = require('../routes/distribution.routes');
    const app = express(); app.use(express.json()); app.use('/api/v1/agency', agencyRouter); app.use('/api/v1/bank', bankRouter);
    mockQuery.mockImplementation(async (sql) => {
      if (/FROM distribution_agents ag/.test(sql)) {
        expect(sql).not.toMatch(/ag\.\*/);
        return rows([{ agent_id: 'a1', agent_code: 'AGT-1', first_name: 'A', cards_issued: 2, cardholder_count: '2' }]);
      }
      if (/FROM distribution_network/.test(sql)) return rows([{ agency_name: 'Centre', agent_name: 'A', password_hash: 'empreinte-leak', mfa_secret: 'SECRETTOTPDETEST', email: 'a@b.c' }]);
      return rows([]);
    });
    const agency = token({ type: 'distribution', role: 'agency_admin', sub: 'u1', bankId: 'b1', agencyId: 'ag1' });
    const r1 = await request(app).get('/api/v1/agency/agents').set('Authorization', `Bearer ${agency}`);
    expect(r1.status).toBe(200); expect(r1.body.data[0]).toMatchObject({ agent_id: 'a1', agent_code: 'AGT-1' });
    const bank = token({ type: 'distribution', role: 'bank_admin', sub: 'u2', bankId: 'b1' });
    const r2 = await request(app).get('/api/v1/bank/network').set('Authorization', `Bearer ${bank}`);
    expect(r2.status).toBe(200);
    expect(r2.body.data[0]).toEqual({ agency_name: 'Centre', agent_name: 'A', email: 'a@b.c' });
    expect(JSON.stringify(r2.body)).not.toMatch(/leak|SECRETTOTPDETEST|password_hash|mfa_secret/);
  });
});

// ─── 2. Configurations de notification ───
describe('constat 2 : secrets de notification', () => {
  let app;
  beforeAll(() => { app = express(); app.use(express.json()); app.use('/api/v1/admin', require('../routes/admin.routes')); });
  const ops = token({ type: 'admin', sub: '33333333-3333-4333-8333-333333333333', role: 'ops_admin' });
  const support = token({ type: 'admin', sub: '44444444-4444-4444-8444-444444444444', role: 'support_agent' });

  test('POST /notification-configs chiffre smtp_pass à l’écriture (enc:v1:), jamais en clair en base', async () => {
    mockQuery.mockImplementation(async (sql) => (/SELECT config_id, extra_params FROM api_configurations/.test(sql) ? rows([]) : rows([])));
    const r = await request(app).post('/api/v1/admin/notification-configs').set('Authorization', `Bearer ${ops}`)
      .send({ section: 'smtp', smtp_host: 'smtp.example.test', smtp_port: 587, smtp_user: 'user@example.test', smtp_pass: FAKE_SMTP_PASS });
    expect(r.status).toBe(200);
    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO api_configurations/.test(sql));
    expect(insert).toBeDefined();
    const stored = JSON.parse(insert[1][2]);
    expect(stored.smtp_host).toBe('smtp.example.test');
    expect(stored.smtp_pass).toMatch(/^enc:v1:/);
    expect(secrets.decrypt(stored.smtp_pass)).toBe(FAKE_SMTP_PASS);
    expect(JSON.stringify(insert[1])).not.toContain(FAKE_SMTP_PASS);
  });

  test('GET /api-configs : extra_params masqués ; support_agent → 403 ; GET /notification-configs masqué et réservé', async () => {
    const sealed = secrets.encrypt(FAKE_SMTP_PASS);
    mockQuery.mockImplementation(async (sql) => (/FROM api_configurations/.test(sql)
      ? rows([{ config_id: 'c1', provider_key: 'notif_smtp', provider_type: 'notification', extra_params: { smtp_host: 'smtp.example.test', smtp_pass: sealed, wa_token: FAKE_WA_TOKEN }, last_tested_at: null, last_test_ok: null }])
      : rows([])));
    const list = await request(app).get('/api/v1/admin/api-configs').set('Authorization', `Bearer ${ops}`);
    expect(list.status).toBe(200);
    expect(list.body.data[0].extra_params).toEqual({ smtp_host: 'smtp.example.test', smtp_pass: { configured: true, last4: expect.any(String) }, wa_token: { configured: true, last4: FAKE_WA_TOKEN.slice(-4) } });
    expect(JSON.stringify(list.body)).not.toMatch(new RegExp(`${FAKE_SMTP_PASS}|${FAKE_WA_TOKEN}|enc:v1`));
    expect((await request(app).get('/api/v1/admin/api-configs').set('Authorization', `Bearer ${support}`)).status).toBe(403);
    const notif = await request(app).get('/api/v1/admin/notification-configs').set('Authorization', `Bearer ${ops}`);
    expect(notif.status).toBe(200);
    expect(notif.body.smtp_pass).toEqual({ configured: true, last4: expect.any(String) });
    expect(JSON.stringify(notif.body)).not.toMatch(new RegExp(`${FAKE_SMTP_PASS}|enc:v1`));
    expect((await request(app).get('/api/v1/admin/notification-configs').set('Authorization', `Bearer ${support}`)).status).toBe(403);
  });
});

// ─── 3. Secrets MFA chiffrés ───
describe('constat 3 : secrets TOTP chiffrés au repos', () => {
  const plain = speakeasy.generateSecret({ length: 20 }).base32;
  const code = () => speakeasy.totp({ secret: plain, encoding: 'base32' });

  test('verifyTotp accepte un secret chiffré et un secret hérité en clair ; un chiffré illisible est refusé', () => {
    expect(auth.verifyTotp(plain, code())).toBe(true);
    const sealed = auth.sealMfaSecret(plain);
    expect(sealed).toMatch(/^enc:v1:/); expect(sealed).not.toContain(plain);
    expect(auth.verifyTotp(sealed, code())).toBe(true);
    expect(auth.verifyTotp(sealed, '000000')).toBe(false);
    expect(auth.verifyTotp('enc:v1:AAAA:BBBB:CCCC', code())).toBe(false);
    expect(auth.openMfaSecret(sealed)).toBe(plain);
  });

  test('beginTotpEnrollment écrit un secret chiffré (2FA inactive et remplacement)', async () => {
    mockQuery.mockImplementation(async (sql) => (/SELECT mfa_secret/.test(sql) ? rows([{ mfa_secret: null, enabled: false }]) : rows([])));
    const r = await auth.beginTotpEnrollment({ table: 'merchant_users', idCol: 'user_id', id: 'u1', label: 'x', issuer: 'C-Pay' });
    expect(r.status).toBe(200);
    const upd = mockQuery.mock.calls.find(([sql]) => /UPDATE merchant_users SET mfa_secret=\$1/.test(sql));
    expect(upd[1][0]).toMatch(/^enc:v1:/);
    expect(secrets.decrypt(upd[1][0])).toBe(r.body.secret);
    // remplacement : secret actif chiffré en base, code courant exigé, nouveau secret chiffré en attente
    const active = auth.sealMfaSecret(plain);
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (sql) => (/SELECT mfa_secret/.test(sql) ? rows([{ mfa_secret: active, enabled: true }]) : rows([])));
    const r2 = await auth.beginTotpEnrollment({ table: 'merchant_users', idCol: 'user_id', id: 'u1', label: 'x', issuer: 'C-Pay', token: code() });
    expect(r2.status).toBe(200); expect(r2.body.replacing).toBe(true);
    const pend = mockQuery.mock.calls.find(([sql]) => /SET mfa_pending_secret=\$1/.test(sql));
    expect(pend[1][0]).toMatch(/^enc:v1:/);
  });
});

// ─── 5. Journaux masqués ───
describe('constat 5 : journaux', () => {
  test('redact masque clés sensibles, e-mails, téléphones, jetons Bearer et longues chaînes ; borne la taille', () => {
    const out = redact({
      txnId: 'TXN-1', email: 'client@example.com', msisdn: '242061234567', phone: '+242 06 123 45 67',
      authorization: 'Bearer abc', access_token: 'eyJhbGciOiJIUzI1NiJ9.x.y', nested: { client_secret: 's', note: 'contact jean.k@mail.cg au +242061234567' },
      body: 'token=' + 'A1'.repeat(30), big: 'x'.repeat(5000), id: '852ee948-1be1-48b1-9907-41985325114a', amount: 5000,
    });
    expect(out.txnId).toBe('TXN-1'); expect(out.amount).toBe(5000); expect(out.id).toBe('852ee948-1be1-48b1-9907-41985325114a');
    expect(out.email).toBe('***'); expect(out.msisdn).toBe('***'); expect(out.phone).toBe('***'); expect(out.authorization).toBe('***'); expect(out.access_token).toBe('***');
    expect(out.nested.client_secret).toBe('***');
    expect(out.nested.note).not.toMatch(/jean\.k@mail\.cg|242061234567/);
    expect(out.body).not.toMatch(/A1A1A1A1A1/);
    expect(out.big.length).toBeLessThan(2100);
    const err = redact(new Error('login failed for user@example.com'));
    expect(err.message).not.toMatch(/user@example\.com/);
  });

  test('summarizeProviderResponse ne renvoie jamais le corps complet', () => {
    const r = { statusCode: 200, body: { status: { code: '200', success: true, message: 'ok' }, data: { transaction: { id: 'T1', status: 'TS', msisdn: '242061234567' }, subscriber: { email: 'c@d.e' } } } };
    const s = summarizeProviderResponse(r);
    expect(s).toMatchObject({ httpStatus: 200, transactionStatus: 'TS', status: { code: '200', success: true } });
    expect(JSON.stringify(s)).not.toMatch(/242061234567|c@d\.e/);
  });

  test('le logger de production masque les métadonnées (format Winston)', () => {
    jest.isolateModules(() => {
      jest.unmock('../config/logger');
      const winston = require('winston');
      const captured = [];
      const { Writable } = require('stream');
      const sink = new Writable({ write(chunk, enc, cb) { captured.push(String(chunk)); cb(); } });
      const stream = new winston.transports.Stream({ stream: sink });
      const logger = jest.requireActual('../config/logger');
      logger.add(stream);
      logger.info('AIRTEL collectPayment', { msisdn: '242061234567', response: { email: 'x@y.z' }, token: 'secret' });
      logger.remove(stream);
      const line = captured.join('');
      expect(line).toMatch(/AIRTEL collectPayment/);
      expect(line).not.toMatch(/242061234567|x@y\.z|secret/);
    });
  });
});
