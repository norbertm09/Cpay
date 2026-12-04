import axios from 'axios';
import toast from '../utils/toast';

export const apiBaseUrl = import.meta.env.REACT_APP_API_BASE_URL || '';

// ─── Jeton d'accès ────────────────────────────────────────────────
// Lot 2 (audit 2026-11-02 portails P1-2) : l'access token (15 min) vit EN MÉMOIRE, comme sur les portails
// marchand et porteur — plus jamais dans localStorage, où une XSS ou une extension l'exfiltrait. Le refresh
// opaque reste dans le cookie HttpOnly cp_rt_admin (path /api/v1/admin/auth) posé par le backend ;
// useAuth refait un refresh silencieux au démarrage. withCredentials est donc indispensable sur
// /auth/refresh et /auth/logout.
let accessToken = null;
const tokenListeners = new Set();
// Purge unique du jeton hérité de l'ancien stockage.
try { localStorage.removeItem('admin_token'); } catch (e) { /* navigation privée */ }

export const getToken = () => accessToken;
export const setToken = (t) => {
  accessToken = t || null;
  tokenListeners.forEach((fn) => fn(accessToken));
};
export const clearToken = () => setToken(null);
export const onTokenChange = (fn) => { tokenListeners.add(fn); return () => tokenListeners.delete(fn); };

// Décodage local du JWT (base64url, expiration vérifiée). Repli si
// /auth/me est injoignable ; GET /auth/me reste la source du profil.
export const decodeJwt = (t) => {
  try {
    const b = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const p = JSON.parse(atob(b.padEnd(b.length + ((4 - (b.length % 4)) % 4), '=')));
    if (!p.exp || p.exp * 1000 <= Date.now()) return null;
    return p;
  } catch (e) { return null; }
};

const api = axios.create({ baseURL: `${apiBaseUrl}/api/v1/admin`, withCredentials: true });
// Rails (Visa Direct, Mastercard Developers) sont montés sous /api/v1/rails.
const railsHttp = axios.create({ baseURL: `${apiBaseUrl}/api/v1/rails`, withCredentials: true });

const attachAuth = (instance) => {
  instance.interceptors.request.use((cfg) => {
    const token = getToken();
    if (token) cfg.headers.Authorization = `Bearer ${token}`;
    return cfg;
  });
};
attachAuth(api); attachAuth(railsHttp);

// Appel de refresh nu (hors instance api) : aucune récursion d'intercepteur
// si le refresh lui-même répond 401.
const callRefresh = () => axios.post(`${apiBaseUrl}/api/v1/admin/auth/refresh`, {}, { withCredentials: true });

// Une seule requête de refresh à la fois : les 401 concurrents attendent la
// même promesse, sinon la rotation côté serveur révoquerait les suivants.
let refreshPromise = null;
export const refreshAccessToken = () => {
  if (!refreshPromise) {
    refreshPromise = callRefresh()
      .then(({ data }) => {
        if (!data.access_token) throw new Error('no access_token');
        setToken(data.access_token);
        return data.access_token;
      })
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
};

// Routes d'authentification non protégées : un 401 est une réponse métier,
// pas un jeton expiré. /auth/me, /auth/change-password, /auth/2fa/*
// passent par le refresh comme toute route protégée.
const NO_REFRESH_RE = /\/auth\/(login|refresh|2fa\/validate|forgot-password|reset-password)(\?|$)/;

export const logoutLocal = () => {
  clearToken();
  if (window.location.pathname !== '/login') window.location.href = '/login';
};

// Audit 2026-11-10 § 3 : la requête en attente n'est rejouée que si la session rafraîchie est celle du même
// administrateur (sub + rôle) ; sinon déconnexion locale, jamais de rejeu sous une autre identité.
const rawClaims = (t) => { try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return null; } };
export const identityOf = (token) => { const c = token ? rawClaims(token) : null; return c ? `${c.sub}|${c.role || ''}` : null; };
export const sameIdentity = (previousToken, nextToken) => { const a = identityOf(previousToken); const b = identityOf(nextToken); return !a || !b || a === b; };
export const SESSION_CHANGED = 'SESSION_CHANGED';

const onResponseError = (instance) => async (err) => {
  const st = err.response?.status;
  const original = err.config;
  const isAuthRoute = NO_REFRESH_RE.test(original?.url || '');
  if (st === 401 && original && !original._retry && !isAuthRoute) {
    original._retry = true;
    const previous = String(original.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
    try {
      const t = await refreshAccessToken();
      if (!sameIdentity(previous, t)) {
        toast.error('Votre session a changé de compte : reconnectez-vous.');
        logoutLocal();
        const changed = new Error('Session changée pendant le rafraîchissement'); changed.code = SESSION_CHANGED;
        return Promise.reject(changed);
      }
      original.headers.Authorization = `Bearer ${t}`;
      return instance(original);
    } catch (e) {
      if (e?.code === SESSION_CHANGED) return Promise.reject(e);
      logoutLocal();
    }
  } else if (st === 403 && !original?.silent403) {
    // Droits insuffisants : la session reste valide, on prévient sans rediriger
    setTimeout(() => { if (!err.handled) toast.error('Accès refusé : vos droits ne permettent pas cette action.'); }, 30);   // un seul toast (errors.js)
  }
  return Promise.reject(err);
};
api.interceptors.response.use((r) => r, onResponseError(api));
railsHttp.interceptors.response.use((r) => r, onResponseError(railsHttp));

// Lecture « discrète » : un 403 n'affiche pas de toast (blocs optionnels du tableau de bord).
const quiet = { silent403: true };

// ─── Auth & compte ────────────────────────────────────────────────
export const authApi = {
  login: (data) => api.post('/auth/login', data),
  validate2fa: (data) => api.post('/auth/2fa/validate', data),
  me: () => api.get('/auth/me'),
  logout: () => api.post('/auth/logout'),
  changePassword: (data) => api.post('/auth/change-password', data),
  mfaStatus: () => api.get('/auth/2fa/status'),
  mfaSetup: (token) => api.post('/auth/2fa/setup', token ? { token } : {}),   // token : code courant si la 2FA est deja active
  mfaVerify: (token) => api.post('/auth/2fa/verify', { token }),
  mfaDisable: (token) => api.post('/auth/2fa/disable', { token }),
};

// ─── Tableau de bord / monitoring ─────────────────────────────────
export const monitorApi = {
  stats: () => api.get('/stats/global'),
  live: () => api.get('/activity/live'),
  health: () => axios.get(`${apiBaseUrl}/health`, { withCredentials: false }),
  notifications: () => api.get('/notifications'),
  markRead: (id) => api.patch(`/notifications/${id}/read`),
  markAllRead: () => api.patch('/notifications/read-all'),
};

// ─── Marchands ────────────────────────────────────────────────────
export const merchantsApi = {
  list: (params) => api.get('/merchants', { params }),
  get: (id) => api.get(`/merchants/${id}`),
  create: (data) => api.post('/merchants', data),
  setStatus: (id, data) => api.patch(`/merchants/${id}/status`, data),
  setKyb: (id, data) => api.patch(`/merchants/${id}/kyb`, data),
  kyb: (id) => api.get(`/merchants/${id}/kyb`),
  reviewKybDoc: (id, docId, data) => api.patch(`/merchants/${id}/kyb/documents/${docId}`, data),
  addKybDoc: (id, data) => api.post(`/merchants/${id}/kyb/documents`, data),
  saveFees: (id, fees) => api.put(`/merchants/${id}/fees`, { fees }),
  velocity: (id) => api.get(`/merchants/${id}/velocity`),
  saveVelocity: (id, data) => api.put(`/merchants/${id}/velocity`, data),
  integrations: (id) => api.get(`/integrations/merchant/${id}`),
  testEvent: (id, data) => api.post(`/integrations/merchant/${id}/test-event`, data),
  pilotState: (id) => api.get(`/pilot/merchants/${id}`, quiet),
  countryDefaults: () => api.get('/country-defaults'),
  // Lot 4/7 : demandes de suppression de compte (super_admin, ops_admin) — status = pending | processed | rejected | cancelled | all
  deletionRequests: (params) => api.get('/account-deletion-requests', { params }),
  processDeletion: (id, data) => api.patch(`/account-deletion-requests/${id}`, data),
  purgeDeletion: (id, data) => api.post(`/account-deletion-requests/${id}/purge`, data || {}),   // audit 2026-12-03 : effacement distinct de la fermeture
};

// Utilisateurs marchands (merchant_users) et réinitialisation (vague 3).
export const usersApi = {
  list: (params) => api.get('/users', { params }),
  create: (data) => api.post('/users', data),
  setActive: (id, is_active) => api.patch(`/users/${id}/status`, { is_active }),
  // type = merchant (défaut) | admin ; réponse { tempPassword } affichée une seule fois
  resetPassword: (id, type = 'merchant') => api.post(`/users/${id}/reset-password`, { type }, { params: { type } }),
};

// ─── Opérations ───────────────────────────────────────────────────
export const txnApi = {
  list: (params) => api.get('/transactions', { params }),
  get: (id) => api.get(`/transactions/${id}`),
  reconcile: (data) => api.post('/reconcile', data),
};

export const fraudApi = {
  events: (params) => api.get('/fraud/events', { params }),
  review: (id, outcome) => api.patch(`/fraud/events/${id}/review`, { outcome }),
  rules: () => api.get('/fraud/rules'),
  createRule: (data) => api.post('/fraud/rules', data),
  updateRule: (id, data) => api.put(`/fraud/rules/${id}`, data),
  alerts: (params) => api.get('/alerts', { params, ...quiet }),
  resolveAlert: (id, note) => api.patch(`/alerts/${id}/resolve`, { note }),
};

export const terminalsApi = {
  list: (params) => api.get('/terminals', { params }),
  setStatus: (id, status) => api.patch(`/terminals/${id}/status`, { status }),
  unblock: (id) => api.patch(`/terminals/${id}/unblock`),
};

// Règlements : lots J+1 (settlement_batches, rôles super_admin/finance_admin)
// et virements bancaires en attente (merchant_transfers pending_settlement).
export const financeApi = {
  batches: (params) => api.get('/finance/settlements', { params, ...quiet }),
  validateBatch: (id, data) => api.patch(`/finance/settlements/${id}/validate`, data),
  rejectBatch: (id, reason) => api.patch(`/finance/settlements/${id}/reject`, { reason }),
  exportCsv: () => api.get('/finance/settlements/export', { responseType: 'blob' }),
  runSettlement: () => api.post('/settlement/run'),
  payouts: (status = 'pending_settlement') => api.get('/settlements', { params: { status }, ...quiet }),
  payoutsSummary: () => api.get('/settlements/summary', quiet),
  completePayout: (id, data) => api.post(`/settlements/${id}/complete`, data),
  rejectPayout: (id, reason) => api.post(`/settlements/${id}/reject`, { reason }),
};

// ─── Caisse (vague 4) — docs/CAISSE-API.md §8, rôles super_admin / ops_admin ──
export const cashApi = {
  reconciliationStatus: () => api.get('/cash/reconcile/status', quiet),
  bankAccounts: (params) => api.get('/cash/bank-accounts', { params, ...quiet }),
  verifyBankAccount: (id, data) => api.post(`/cash/bank-accounts/${id}/verify`, data),
  rejectBankAccount: (id, reason) => api.post(`/cash/bank-accounts/${id}/reject`, { reason }),
  stats: () => api.get('/cash/stats', quiet),
  transfers: (params) => api.get('/cash/transfers', { params, ...quiet }),
  transfer: (id) => api.get(`/cash/transfers/${id}`),
  confirmFunds: (id, data) => api.post(`/cash/transfers/${id}/confirm-funds`, data),
  markExecuted: (id, data) => api.post(`/cash/transfers/${id}/mark-executed`, data),
  reject: (id, reason) => api.post(`/cash/transfers/${id}/reject`, { reason }),
  // Audit 2026-11-10 : décision Finance sur un retrait incertain (unknown/processing/sending/pending) — jamais de renvoi
  resolve: (id, data) => api.post(`/cash/transfers/${id}/resolve`, data),
  platformAccounts: () => api.get('/cash/platform-accounts', quiet),
  createPlatformAccount: (data) => api.post('/cash/platform-accounts', data),
  updatePlatformAccount: (id, data) => api.patch(`/cash/platform-accounts/${id}`, data),
};

// ─── Rails (super_admin / ops_admin) — /api/v1/rails ─────────────
export const railsApi = {
  visaQuery: (params) => railsHttp.get('/visa-direct/transaction-query', { params }),
  visaBalance: (params) => railsHttp.get('/visa-payouts/v3/account-balance', { params }),
  visaPayouts: (params) => railsHttp.get('/visa-payouts/v3/payouts', { params }),
  mcServices: () => railsHttp.get('/mastercard-developers/services'),
  mcProjects: () => railsHttp.get('/mastercard-developers/projects'),
  mcProject: (id) => railsHttp.get(`/mastercard-developers/projects/${id}`),
};

// ─── Support & CRM ────────────────────────────────────────────────
export const supportApi = {
  tickets: (params) => api.get('/support/tickets', { params }),
  ticket: (id) => api.get(`/support/tickets/${id}`),
  reply: (id, data) => api.post(`/support/tickets/${id}/messages`, data),
  setStatus: (id, data) => api.patch(`/support/tickets/${id}/status`, data),
  assignMe: (id) => api.patch(`/support/tickets/${id}/assign`),
  escalate: (id, data) => api.post(`/support/tickets/${id}/escalate`, data),
  agents: () => api.get('/support/agents'),
  cardholderClaims: () => api.get('/claims', quiet),
  incidents: () => api.get('/incidents', quiet),
};

// Contrat : backend/src/routes/crm-admin.routes.js (docs/ASSISTANT-API.md §3)
export const crmApi = {
  stats: () => api.get('/crm/stats', quiet),
  leads: (params) => api.get('/crm/leads', { params }),
  updateLead: (id, data) => api.patch(`/crm/leads/${id}`, data),
  claims: (params) => api.get('/crm/claims', { params }),
  updateClaim: (id, data) => api.patch(`/crm/claims/${id}`, data),
  conversations: (params) => api.get('/crm/conversations', { params }),
  conversation: (id) => api.get(`/crm/conversations/${id}`),
};

// ─── Partenaires & distribution ───────────────────────────────────
export const partnersApi = {
  banks: () => api.get('/partners/banks'),
  bank: (id) => api.get(`/partners/banks/${id}`),
  bankAgencies: (id) => api.get(`/partners/banks/${id}/agencies`),
  bankAgents: (id) => api.get(`/partners/banks/${id}/agents`),
  createBank: (data) => api.post('/partners/banks', data),
  updateBank: (id, data) => api.patch(`/partners/banks/${id}`, data),
  setBankStatus: (id, status) => api.patch(`/partners/banks/${id}/status`, { status }),
  agencies: () => api.get('/partners/agencies/all'),
  agents: () => api.get('/partners/agents/all'),
  tenants: () => api.get('/tenants'),
  createTenant: (data) => api.post('/tenants', data),
  updateTenant: (id, data) => api.patch(`/tenants/${id}`, data),
};

// ─── Configuration ────────────────────────────────────────────────
// Capacités pays (vague 6, lot 2) : matrice calculée côté serveur (statuts, prérequis, pilotes) — lecture seule.
export const capabilitiesApi = {
  matrix: (refresh) => api.get('/capabilities', { params: refresh ? { refresh: 1 } : undefined }),
  refresh: () => api.post('/capabilities/refresh'),
  publicSummary: () => axios.get(`${apiBaseUrl}/api/v1/public/capabilities`, { withCredentials: false }),
};

export const configApi = {
  apiConfigs: (params) => api.get('/api-configs', { params }),
  apiConfig: (id) => api.get(`/api-configs/${id}`),
  envStatus: () => api.get('/api-configs/env-status'),
  updateApiConfig: (key, data) => api.put(`/api-configs/${key}`, data),
  testApiConfig: (key) => api.post(`/api-configs/${key}/test`),
  countryDefaults: () => api.get('/country-defaults'),
  notifConfigs: () => api.get('/notification-configs'),
  saveNotifConfig: (data) => api.post('/notification-configs', data),
  testNotifConfig: (section) => api.post('/notification-configs/test', { section }),
  sendTestNotif: (section, to) => api.post('/notification-configs/send-test', { section, to }),
  adminUsers: () => api.get('/admin-users'),
  createAdmin: (data) => api.post('/admin-users', data),
  updateAdmin: (id, data) => api.patch(`/admin-users/${id}`, data),
  auditLogs: (params) => api.get('/audit-logs', { params, ...quiet }),
  pilotFeatures: () => api.get('/pilot/features'),
  updateFeature: (key, data) => api.put(`/pilot/features/${key}`, data),
  pilotPrograms: () => api.get('/pilot/programs'),
  pilotReadiness: () => api.get('/pilot/readiness'),
};

export default api;
