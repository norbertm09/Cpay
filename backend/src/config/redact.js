'use strict';
/**
 * Audit du 3 décembre 2026 (confidentialité, constat 5) — masquage des journaux.
 *
 * Les réponses opérateur étaient journalisées intégralement (jetons, e-mails, MSISDN). `redact` masque, en
 * profondeur, les clés sensibles et les motifs reconnaissables (e-mail, numéro de téléphone, jeton Bearer, longue
 * chaîne hexadécimale ou base64), et borne la taille des chaînes. Branché comme format Winston (logger.js) : tout
 * `logger.*(message, meta)` est masqué, y compris les objets imbriqués et les erreurs.
 */
const KEY_RE = /(^|_|-)(password|passwd|pass|pwd|secret|pin|otp|cvv|cvc|token|access_token|refresh_token|authorization|api_key|apikey|client_secret|private_key|subscription_key|msisdn|phone|email|iban|account_number|card_number|pan)(_|-|$)/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?<![\w/])\+?\d[\d \-.]{7,}\d(?![\w/])/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const LONG_SECRET_RE = /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}\b/g;
const MAX_STRING = 2000;

const maskPhone = (s) => { const d = s.replace(/\D/g, ''); return d.length < 6 ? '***' : `${s.slice(0, 4)}…${d.slice(-2)}`; };
const redactString = (s) => {
  let out = s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…[${s.length - MAX_STRING} car. tronqués]` : s;
  out = out.replace(BEARER_RE, '$1 ***');
  out = out.replace(EMAIL_RE, (m) => `${m[0]}***@${m.split('@')[1].replace(/^[^.]+/, '***')}`);
  out = out.replace(PHONE_RE, (m) => maskPhone(m));
  out = out.replace(LONG_SECRET_RE, (m) => (/^[0-9a-f-]{36}$/i.test(m) ? m : `${m.slice(0, 4)}***`));
  return out;
};

const redact = (value, depth = 0, seen = new WeakSet()) => {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (value instanceof Error) {
    const e = { name: value.name, message: redactString(String(value.message || '')), code: value.code };
    if (value.stack) e.stack = redactString(String(value.stack));
    return e;
  }
  if (depth > 6) return '[profondeur]';
  if (seen.has(value)) return '[cycle]';
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (KEY_RE.test(k)) { out[k] = v === null || v === undefined || v === '' ? v : '***'; continue; }
    out[k] = redact(v, depth + 1, seen);
  }
  return out;
};

/** Résumé sûr d'une réponse HTTP opérateur : code, statut métier, message — jamais le corps complet. */
const summarizeProviderResponse = (r) => {
  const body = r && r.body && typeof r.body === 'object' ? r.body : {};
  return {
    httpStatus: r ? r.statusCode : undefined,
    status: body.status && typeof body.status === 'object' ? { code: body.status.code, success: body.status.success, message: body.status.message && redactString(String(body.status.message)) } : body.status,
    transactionStatus: body.data?.transaction?.status || body.data?.status || body.transaction?.status,
    message: typeof body.message === 'string' ? redactString(body.message) : undefined,
    keys: Object.keys(body).slice(0, 20),
  };
};

module.exports = { redact, redactString, summarizeProviderResponse, KEY_RE };
