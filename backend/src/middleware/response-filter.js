'use strict';
/**
 * Audit du 3 décembre 2026 (confidentialité, constat 1) — filtre de sortie des réponses API.
 *
 * Certaines routes renvoient des lignes entières (`SELECT t.*`, vues `distribution_network`, `agency_dashboard`…) dont
 * les colonnes ne sont pas toutes connues du code : des empreintes de mots de passe et des secrets MFA sont sortis
 * vers des comptes agence / agent. `omitSensitive` retire, en profondeur, toute clé dont le nom désigne un secret ou
 * une donnée d'authentification, quel que soit le schéma. Les routes utilisent en plus des listes de colonnes
 * explicites quand elles sont connues ; ce filtre est le filet de sécurité.
 */
const SENSITIVE_RESPONSE_KEY_RE = /(^|_)(password|passwd|pwd|secret|pin|cvv|cvc|token|api_key|apikey|private_key|salt|hash|otp)(_|$)|mfa_|^card_number$|^pan$|^id_number$/i;

const omitSensitive = (value, { allow = [] } = {}) => {
  if (Array.isArray(value)) return value.map((v) => omitSensitive(v, { allow }));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_RESPONSE_KEY_RE.test(k) && !allow.includes(k)) continue;
    out[k] = (v && typeof v === 'object' && !(v instanceof Date)) ? omitSensitive(v, { allow }) : v;
  }
  return out;
};

/** res.json enveloppé : chaque corps passe par omitSensitive. À poser sur un routeur entier (router.use(filterResponses())). */
const filterResponses = (opts) => (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(omitSensitive(body, opts));
  next();
};

module.exports = { omitSensitive, filterResponses, SENSITIVE_RESPONSE_KEY_RE };
