/**
 * Bandito Taxito API — Cloudflare Worker (Phase 2 backend).
 * API v1.1.0. Replaces the Google Apps Script backend (Code.gs v0.3.18)
 * action for action, so the app only has to change how it calls the server.
 *
 * Data: D1 (env.DB). Files: R2 (env.FILES). Sign-in: Cloudflare Access.
 * Every query is scoped to the signed-in user; the user is never taken
 * from the request body.
 */

const API_VERSION = 'api-v1.14.0';

// api-v1.5.0: Request access (copied from PV Dogleg). People who sign in but are not on the
// list send a request; the admin gets an email alert and approves or denies in Settings > Users.
const APP_URL = 'https://bandito.purosvagos.com';
const ALERT_TO = 'will@purosvagos.com';
const ALERT_FROM = 'bandito@notify.purosvagos.com'; // must be on an onboarded Email Sending domain

const RECEIPT_AI = {
  // 12/19 admin check: full flash models hung or 503 'high demand'; lite models answered in 1-5s.
  defaultModel: 'gemini-3.5-flash-lite',
  fallbackModels: ['gemini-3.1-flash-lite', 'gemini-3.5-flash'],
  draftMinutes: 10,
  maxImageBytes: 6 * 1024 * 1024,
  maxImageCount: 4,
  categories: ['Materials', 'Fuel', 'Tools', 'Meals', 'Parking/Tolls', 'Supplies', 'Repair/Service', 'Other'],
  reimbursableValues: ['Unknown', 'Yes', 'No'],
  paymentMethodValues: ['Unknown', 'Card', 'Cash', 'Check', 'Bank / ACH', 'Other'],
  missingFields: ['vendor', 'receiptDate', 'invoiceNumber', 'totalAmount', 'subtotal', 'salesTax', 'paymentMethod', 'cardLast4', 'category', 'client', 'site', 'notes', 'reimbursable']
};

const DEFAULT_SETTINGS = [
  ['appName', 'Bandito Taxito', 'Visible app name.'],
  ['defaultClientCompany', '', 'Optional default company/client to reduce phone typing.'],
  ['defaultPayType', 'Day rate', 'Options: Day rate, Hourly, No pay tracking, Unknown.'],
  ['defaultRate', '', 'Optional day/hour rate for estimated pay only.'],
  ['taxReservePercent', '25', 'Simple reminder percent only. Not tax advice.'],
  ['quarterlyReminderEnabled', 'TRUE', 'Used by the Tax Helper screen.'],
  ['nextTaxReviewDate', '', 'User/CPA should confirm exact date.'],
  ['defaultUser', '', 'Optional.'],
  ['defaultMileageRate', '', 'Optional. Confirm current rate before using.']
];

// api-v1.8.0: Income + tax payments + tax profile. Dropdown values are checked here so the
// database only ever holds the app's own choices. No SSN or bank/account numbers are ever stored.
const INCOME_METHODS = ['Check', 'Direct deposit', 'Cash', 'App (Venmo/Zelle/etc.)', 'Other'];
const FORM_1099_VALUES = ['Yes', 'No', 'Not sure'];
const TAX_AGENCIES = ['Federal', 'State'];
const TAX_PERIODS = ['Q1', 'Q2', 'Q3', 'Q4', 'Extension', 'Other'];
const FILING_STATUSES = ['', 'Single', 'Married filing jointly', 'Married filing separately', 'Head of household', 'Qualifying surviving spouse'];
// Tax profile lives in the per-user settings table under these keys.
const TAX_PROFILE_KEYS = {
  filingStatus: 'taxFilingStatus', state: 'taxState', w2Wages: 'taxW2Wages',
  w2Withholding: 'taxW2Withholding', reservePercent: 'taxReservePercent'
};

// api-v1.9.0: Tax profile fields filled from a form photo remember which form (W-2 / W-4) so the app can show
// "Filled from W-2". Kept as one JSON settings value; no schema change.
const TAX_FILLED_FROM_KEY = 'taxFilledFrom';
const INCOME_DOC_TYPES = ['1099-NEC', '1099-K', '1099-MISC', 'Invoice', 'Pay stub', 'Other'];

// api-v1.10.0: Year-end documents checklist + "What changed this year?" answers, per tax year.
// One JSON settings value (no schema change). Holds only statuses, yes/no answers, a short note and
// two odometer readings: never a document, SSN or bank number.
const YEAR_END_KEY = 'yearEnd';
const YEAR_END_DOCS = ['nec', 'k', 'w2', 'w4', 'est', 'odo'];
const YEAR_END_DOC_STATUS = ['', 'done', 'none'];
const YEAR_END_CHANGES = ['filing', 'moved', 'dependents', 'vehicle', 'homeOffice', 'payers', 'equipment'];
const YEAR_END_ANSWERS = ['', 'yes', 'no'];

// api-v1.11.0: set-aside estimate plan per tax year (settings key taxPlan, JSON, no schema change):
// {year: {base, adjustments:[{label, kind: 'percent'|'amount', value}], note, priorTax, highAgi}}.
// The tax math runs in the app from logged totals; the AI only turns typed changes into adjustments.
const TAX_PLAN_KEY = 'taxPlan';

// api-v1.13.0: My assets (trucks, tractors, mowers, land, home...). One JSON settings value:
// [{id, name, use: 'Work'|'Personal'|'Both', active}]. Receipts store the id (receipts.asset_id), so a rename
// keeps the history. Assets are hidden (active: false), never deleted.
const ASSETS_KEY = 'assets';
const ASSET_USES = ['Work', 'Personal', 'Both'];
const MAX_ASSETS = 100;
// Categories the standard mileage rate already covers for a car or truck.
const VEHICLE_COST_CATEGORIES = ['Fuel', 'Repair/Service'];

// Logbook edit rules: app field name -> D1 column. Same editable fields as Code.gs.
const LOGBOOK_TYPES = {
  work: {
    table: 'work_log', idCol: 'entry_id',
    fields: { client: 'client', site: 'site', date: 'work_date', notes: 'notes', status: 'status', workPerformed: 'work_performed', startTime: 'start_time', endTime: 'end_time', hours: 'hours', billableDays: 'billable_days' },
    numberFields: ['hours', 'billableDays']
  },
  mileage: {
    table: 'mileage', idCol: 'mileage_id',
    fields: { client: 'client', site: 'site', date: 'trip_date', notes: 'notes', from: 'from_place', to: 'to_place', purpose: 'purpose', startOdometer: 'start_odometer', endOdometer: 'end_odometer', miles: 'miles', reimbursed: 'reimbursed', status: 'status' },
    numberFields: ['startOdometer', 'endOdometer', 'miles']
  },
  receipt: {
    table: 'receipts', idCol: 'receipt_id',
    fields: { client: 'client', site: 'site', date: 'receipt_date', notes: 'notes', vendor: 'vendor', amount: 'amount', category: 'category', reimbursable: 'reimbursable', invoiceNumber: 'invoice_number', paymentMethod: 'payment_method', subtotal: 'subtotal', salesTax: 'sales_tax', cardLast4: 'card_last4', trackOnly: 'track_only', assetId: 'asset_id' },
    numberFields: ['amount', 'subtotal', 'salesTax']
  },
  note: {
    table: 'notes', idCol: 'note_id',
    fields: { client: 'client', site: 'site', date: 'note_date', status: 'status', noteType: 'type', note: 'note' },
    numberFields: []
  },
  tax: {
    table: 'tax_notes', idCol: 'tax_event_id',
    fields: { date: 'event_date', status: 'status', taxType: 'type', amount: 'amount', notes: 'notes' },
    numberFields: ['amount']
  },
  income: {
    table: 'income', idCol: 'income_id',
    fields: { date: 'paid_date', payer: 'payer', amount: 'amount', method: 'method', form1099: 'form_1099', notes: 'notes' },
    numberFields: ['amount'],
    choices: { method: INCOME_METHODS, form1099: FORM_1099_VALUES },
    required: ['amount']
  },
  taxpay: {
    table: 'tax_payments', idCol: 'payment_id',
    fields: { date: 'paid_date', amount: 'amount', agency: 'agency', state: 'state', taxYear: 'tax_year', period: 'period', notes: 'notes' },
    numberFields: ['amount', 'taxYear'],
    choices: { agency: TAX_AGENCIES, period: TAX_PERIODS },
    required: ['amount']
  }
};

// Tables the user can export as CSV, and that go into the nightly backup.
const EXPORT_TABLES = ['work_log', 'mileage', 'receipts', 'notes', 'tax_notes', 'income', 'tax_payments', 'feedback'];
const BACKUP_TABLES = ['users', 'settings', 'clients', 'work_log', 'mileage', 'receipts', 'notes', 'tax_notes', 'income', 'tax_payments', 'feedback', 'audit_log', 'active_sessions', 'requests'];
const BACKUP_KEEP_DAYS = 90;

// api-v1.4.9: GET may only run actions that change nothing. Everything else must be a same-origin POST,
// so a crafted link (or another site) can't make a signed-in user's browser change data.
const GET_ACTIONS = new Set([
  'ping', 'whoami',
  'initialData', 'getInitialData',
  'weeklyReview', 'getWeeklyReview',
  'logbook', 'getLogbook',
  'taxSummary', 'getTaxSummary',
  'reportData', 'getReportData',
  'calendarRange', 'getActiveSessions', 'getReceiptDraft', 'taxEstimateData', 'workForIncome',
  'adminListUsers'
]);

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status || 400;
    this.code = code || '';
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }

    try {
      // Every write must come from this site's own pages (copied from PV Dogleg's sameOrigin()).
      if (request.method !== 'GET' && !sameOrigin(request, url)) {
        throw new ApiError('Request blocked (wrong origin). Reload the app and try again.', 403, 'BAD_ORIGIN');
      }
      const email = await signedInEmail(request, env, url);
      // The app sends people here to sign in; Access shows the login page first, then lands here.
      // Always go back to the app, even when they're not on the list, so they see the Request access form.
      if (url.pathname === '/api/login') {
        return Response.redirect(url.origin + '/', 302);
      }
      const isApiCall = url.pathname === '/api';
      // Read the action once (the body can only be read once).
      const call = isApiCall ? await readApiCall(request, url) : null;
      const user = await loadActiveUser(env, url, email);
      if (!user) {
        // Signed in but not on the list (or removed): the only thing they can do is ask for access.
        if (call && request.method === 'POST' && call.action === 'requestAccess') {
          return json(await submitAccessRequest(env, email, call.payload || {}, request));
        }
        throw await notInvitedError(env, email);
      }

      if (url.pathname.startsWith('/api/file/')) {
        return serveFile(env, user, decodeURIComponent(url.pathname.slice('/api/file/'.length)));
      }
      if (url.pathname === '/api/export') {
        return exportCsv(env, user, url.searchParams.get('table') || '');
      }

      if (!call) throw new ApiError('Not found.', 404);
      const result = await handleAction(env, ctx, user, call.action, call.payload || {});
      return json(result);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 500;
      if (status === 500) console.error('BT_API_ERROR', err && err.stack ? err.stack : String(err));
      const body = { ok: false, message: status === 500 ? 'Server error. Nothing was changed.' : err.message };
      if (err && err.code) body.code = err.code;
      if (err && err.email) body.email = err.email;
      if (err && err.requestStatus !== undefined) body.requestStatus = err.requestStatus;
      return json(body, status);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNightlyBackup(env));
  }
};

/* ------------------------------------------------------------------ */
/* Sign-in (Cloudflare Access)                                         */
/* ------------------------------------------------------------------ */

let accessKeysCache = { keys: null, fetchedAt: 0 };

// Reads action + payload for /api. GET may only run read-only actions (api-v1.4.9).
async function readApiCall(request, url) {
  let action = url.searchParams.get('action') || '';
  let payload = {};
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new ApiError('Request body must be JSON.');
    action = body.action || action;
    payload = body.payload !== undefined ? body.payload : {};
  } else if (request.method === 'GET') {
    if (!GET_ACTIONS.has(clean(action))) throw new ApiError('This action needs a POST from the app.', 405, 'GET_NOT_ALLOWED');
    const raw = url.searchParams.get('payload');
    payload = raw ? parseJsonSafe(raw, {}) : {};
    // Plain query params (like ?limit=50 or ?requestId=...) also count, as in Code.gs.
    for (const [key, value] of url.searchParams) {
      if (key !== 'action' && key !== 'payload' && payload[key] === undefined) payload[key] = value;
    }
  } else {
    throw new ApiError('Method not allowed.', 405);
  }
  return { action: clean(action), payload: payload || {} };
}

// The verified Access email (or the local dev email). Throws 401 if not signed in.
async function signedInEmail(request, env, url) {
  let email = '';

  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (isLocal && env.DEV_USER_EMAIL) {
    // Local development only. Never honored on a real hostname.
    email = String(env.DEV_USER_EMAIL).toLowerCase();
  } else {
    const token = request.headers.get('Cf-Access-Jwt-Assertion') || '';
    if (!token) throw new ApiError('Sign in required.', 401);
    const claims = await verifyAccessJwt(token, env);
    email = String(claims.email || '').toLowerCase();
    if (!email) throw new ApiError('Sign in required.', 401);
  }
  return email;
}

// The user row if this email is on the list and active; otherwise null.
async function loadActiveUser(env, url, email) {
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  const stamp = nowStamp(env);
  let row = await env.DB.prepare('SELECT id, email, role, active, last_seen_at FROM users WHERE email = ?').bind(email).first();
  if (!row && isLocal && env.DEV_USER_EMAIL) {
    // Local development only: the dev user becomes the admin.
    await env.DB.prepare("INSERT OR IGNORE INTO users (email, created_at, last_seen_at, role, active) VALUES (?, ?, ?, 'admin', 1)").bind(email, stamp, stamp).run();
    row = await env.DB.prepare('SELECT id, email, role, active, last_seen_at FROM users WHERE email = ?').bind(email).first();
    await seedSettings(env, row.id);
  }
  // Invite list: only people an admin added (and not removed) get in.
  if (!row || Number(row.active) !== 1) return null;
  if (String(row.last_seen_at || '').slice(0, 13) !== stamp.slice(0, 13)) {
    await env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(stamp, row.id).run();
  }
  return { id: row.id, email: row.email, isAdmin: row.role === 'admin' };
}

// Accept the real origin, or a missing/"null" Origin when the browser itself says the request is same-origin.
function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (origin === url.origin) return true;
  return (!origin || origin === 'null') && request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

async function verifyAccessJwt(token, env) {
  const team = clean(env.ACCESS_TEAM_DOMAIN).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const aud = clean(env.ACCESS_AUD);
  if (!team || !aud) throw new ApiError('Sign-in is not configured yet.', 503);

  const parts = token.split('.');
  if (parts.length !== 3) throw new ApiError('Sign in required.', 401);
  let header, claims;
  try {
    header = JSON.parse(b64urlToText(parts[0]));
    claims = JSON.parse(b64urlToText(parts[1]));
  } catch (err) {
    throw new ApiError('Sign in required.', 401);
  }
  if (header.alg !== 'RS256') throw new ApiError('Sign in required.', 401);

  const keys = await getAccessKeys(team, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await getAccessKeys(team, true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new ApiError('Sign in required.', 401);

  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!valid) throw new ApiError('Sign in required.', 401);

  const nowSec = Math.floor(Date.now() / 1000);
  const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (audList.indexOf(aud) === -1) throw new ApiError('Sign in required.', 401);
  if (claims.iss !== 'https://' + team) throw new ApiError('Sign in required.', 401);
  if (!claims.exp || claims.exp < nowSec) throw new ApiError('Session expired. Sign in again.', 401);
  if (claims.nbf && claims.nbf > nowSec + 60) throw new ApiError('Sign in required.', 401);
  return claims;
}

async function getAccessKeys(team, force) {
  const fresh = Date.now() - accessKeysCache.fetchedAt < 60 * 60 * 1000;
  if (accessKeysCache.keys && fresh && !force) return accessKeysCache.keys;
  const res = await fetch('https://' + team + '/cdn-cgi/access/certs');
  if (!res.ok) throw new ApiError('Sign-in service unavailable. Try again.', 503);
  const body = await res.json();
  accessKeysCache = { keys: body.keys || [], fetchedAt: Date.now() };
  return accessKeysCache.keys;
}

/* ------------------------------------------------------------------ */
/* Action dispatcher (same action names as Code.gs)                    */
/* ------------------------------------------------------------------ */

async function handleAction(env, ctx, user, action, payload) {
  if (action === 'ping') {
    return { ok: true, app: 'Bandito Taxito', version: API_VERSION, timestamp: new Date().toISOString(), user: user.email };
  }
  if (action === 'whoami') return { ok: true, email: user.email, isAdmin: user.isAdmin };

  if (action === 'initialData' || action === 'getInitialData') {
    // One app load = one open (admin usage stats). Never blocks the app if it fails.
    if (ctx && ctx.waitUntil) ctx.waitUntil(countOpen(env, user).catch(() => {}));
    return {
      ok: true,
      version: API_VERSION,
      timestamp: new Date().toISOString(),
      email: user.email,
      isAdmin: user.isAdmin,
      clients: await getClients(env, user),
      settings: await getSettings(env, user),
      weeklyReview: await getWeeklyReview(env, user),
      activeSessions: await getActiveSessions(env, user),
      shareTag: await ensureShareTag(env, user)
    };
  }
  if (action === 'weeklyReview' || action === 'getWeeklyReview') return { ok: true, weeklyReview: await getWeeklyReview(env, user) };
  if (action === 'logbook' || action === 'getLogbook') return { ok: true, logbook: await getLogbook(env, user, payload.limit || 25) };
  if (action === 'taxSummary' || action === 'getTaxSummary') return { ok: true, taxSummary: await getTaxSummary(env, user) };
  if (action === 'reportData' || action === 'getReportData') return { ok: true, report: await getReportData(env, user, payload) };
  if (action === 'calendarRange') return { ok: true, calendar: await getCalendarRange(env, user, payload) };
  if (action === 'taxEstimateData') return { ok: true, data: await getTaxEstimateData(env, user, payload) };
  if (action === 'checkDuplicate') return { ok: true, matches: await findDuplicates(env, user, payload.type, payload.record) };
  if (action === 'workForIncome') return { ok: true, work: await getWorkForIncome(env, user) };

  if (action === 'updateLogbookEntry') return updateLogbookEntry(env, user, payload);
  if (action === 'softDeleteLogbookEntry') return softDeleteLogbookEntry(env, user, payload);
  if (action === 'restoreLogbookEntry') return restoreLogbookEntry(env, user, payload);

  if (action === 'analyzeReceipt') return analyzeReceiptDraft(env, ctx, user, payload);
  if (action === 'getReceiptDraft') return getReceiptDraft(env, user, payload);

  if (action === 'save') return saveByType(env, user, payload.type, payload.payload || payload);
  if (action === 'saveWorkLog') return saveWorkLog(env, user, payload);
  if (action === 'saveMileage') return saveMileage(env, user, payload);
  if (action === 'saveReceipt') return saveReceipt(env, user, payload);
  if (action === 'saveNotePhoto') return saveNotePhoto(env, user, payload);
  if (action === 'saveTaxNote') return saveTaxNote(env, user, payload);
  if (action === 'saveIncome') return saveIncome(env, user, payload);
  if (action === 'saveTaxPayment') return saveTaxPayment(env, user, payload);
  if (action === 'saveTaxProfile') return saveTaxProfile(env, user, payload);
  if (action === 'saveAsset') return saveAsset(env, user, payload);
  if (action === 'saveYearEnd') return saveYearEnd(env, user, payload);
  if (action === 'saveTaxPlan') return saveTaxPlan(env, user, payload);
  if (action === 'parseIncomeChanges') return parseIncomeChanges(env, user, payload);
  if (action === 'readTaxForm') return readTaxForm(env, user, payload);
  if (action === 'readIncomeDoc') return readIncomeDoc(env, user, payload);
  if (action === 'readOdometer') return readOdometer(env, user, payload);
  if (action === 'saveFeedback') return saveFeedback(env, ctx, user, payload);

  if (action === 'syncQueuedItems') {
    const items = Array.isArray(payload) ? payload : (payload.items || []);
    return syncQueuedItems(env, ctx, user, items);
  }

  // Work Session / open trip state kept on the server (survives phone changes).
  if (action === 'getActiveSessions') return { ok: true, activeSessions: await getActiveSessions(env, user) };
  if (action === 'setActiveSession') return setActiveSession(env, user, payload);
  if (action === 'clearActiveSession') return clearActiveSession(env, user, payload);

  // Admin: manage the invite list (admins only).
  if (action.indexOf('admin') === 0) {
    if (!user.isAdmin) throw new ApiError('Admins only.', 403, 'NOT_ADMIN');
    if (action === 'adminListUsers') return adminListUsers(env);
    if (action === 'adminAiPing') return adminAiPing(env);
    if (action === 'adminAddUser') return adminAddUser(env, user, payload);
    if (action === 'adminUpdateUser') return adminUpdateUser(env, user, payload);
    if (action === 'adminSetUserActive') return adminSetUserActive(env, user, payload);
    if (action === 'adminSetUserAdmin') return adminSetUserAdmin(env, user, payload);
    if (action === 'adminMarkInvited') return adminMarkInvited(env, user, payload);
    if (action === 'adminDecideRequest') return adminDecideRequest(env, user, payload);
  }

  throw new ApiError('Unknown API action: ' + action);
}

/* ------------------------------------------------------------------ */
/* Admin: invite list                                                  */
/* ------------------------------------------------------------------ */

function normalizeEmail(value) {
  const email = clean(value).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new ApiError('Enter a valid email address.');
  return email;
}

const ADMIN_USER_COLS = 'id, email, display_name, role, active, created_at, last_seen_at, invited_by, deactivated_at, invited_at';

function mapAdminUser(r, ownerId) {
  return {
    id: r.id, email: r.email, name: r.display_name || '', role: r.role || 'user', active: Number(r.active) === 1,
    createdAt: r.created_at || '', lastSeenAt: r.last_seen_at || '', invitedBy: r.invited_by || '', deactivatedAt: r.deactivated_at || '',
    invitedAt: r.invited_at || '', isOwner: ownerId !== undefined && r.id === ownerId,
    // Came in through an approved access request: they already know about the app, so no invite needed.
    fromRequest: !!r.from_request,
    sharedBy: r.shared_by || ''
  };
}

function mapRequest(r) {
  return { email: r.email, first: r.first, last: r.last, name: (r.first + ' ' + r.last).trim(), status: r.status, createdAt: r.created_at || '', decidedAt: r.decided_at || '', decidedBy: r.decided_by || '', notified: !!r.notified_at, sharedBy: r.shared_by || '' };
}

// The owner is the first user ever added (Will). The owner is always an admin and can't be removed.
async function ownerUserId(env) {
  const row = await env.DB.prepare('SELECT MIN(id) AS id FROM users').first();
  return row && row.id !== null ? Number(row.id) : 0;
}

async function countOpen(env, user) {
  const day = nowStamp(env).slice(0, 10);
  await env.DB.prepare('INSERT INTO app_opens (user_id, day, opens) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET opens = opens + 1').bind(user.id, day).run();
}

// Local day key N days back from today (APP_TIMEZONE).
function dayKeyDaysAgo(env, n) {
  const p = zoneParts(new Date(), env);
  const d = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - n));
  return d.toISOString().slice(0, 10);
}

async function adminUsageStats(env) {
  const d7 = dayKeyDaysAgo(env, 6);
  const d30 = dayKeyDaysAgo(env, 29);
  const res = await env.DB.prepare('SELECT user_id, SUM(opens) AS all_opens, SUM(CASE WHEN day >= ?1 THEN opens ELSE 0 END) AS opens30, SUM(CASE WHEN day >= ?1 THEN 1 ELSE 0 END) AS days30, SUM(CASE WHEN day >= ?2 THEN 1 ELSE 0 END) AS days7 FROM app_opens GROUP BY user_id').bind(d30, d7).all();
  const map = {};
  (res.results || []).forEach((r) => {
    map[r.user_id] = { opens30: Number(r.opens30) || 0, days7: Number(r.days7) || 0, days30: Number(r.days30) || 0, allOpens: Number(r.all_opens) || 0 };
  });
  return map;
}

async function adminListUsers(env) {
  const ownerId = await ownerUserId(env);
  let stats = {};
  try { stats = await adminUsageStats(env); } catch (err) { stats = null; }
  const res = await env.DB.prepare('SELECT ' + ADMIN_USER_COLS + ", EXISTS (SELECT 1 FROM requests q WHERE q.email = users.email AND q.status = 'approved') AS from_request, (SELECT COALESCE(NULLIF(s.display_name, ''), s.email) FROM requests q JOIN users s ON s.email = q.ref_by WHERE q.email = users.email) AS shared_by FROM users ORDER BY active DESC, LOWER(COALESCE(NULLIF(display_name, ''), email))").all();
  const reqs = await env.DB.prepare("SELECT q.*, (SELECT COALESCE(NULLIF(s.display_name, ''), s.email) FROM users s WHERE s.email = q.ref_by) AS shared_by FROM requests q WHERE q.status IN ('pending', 'denied') ORDER BY COALESCE(q.decided_at, q.created_at) DESC").all();
  const all = (reqs.results || []).map(mapRequest);
  return {
    ok: true,
    ownerId: ownerId,
    users: (res.results || []).map((r) => {
      const u = mapAdminUser(r, ownerId);
      if (stats) u.stats = stats[r.id] || { opens30: 0, days7: 0, days30: 0, allOpens: 0 };
      return u;
    }),
    requests: all.filter((r) => r.status === 'pending'),
    denied: all.filter((r) => r.status === 'denied')
  };
}

async function adminGetUser(env, id) {
  const row = await env.DB.prepare('SELECT ' + ADMIN_USER_COLS + ' FROM users WHERE id = ?').bind(Number(id) || 0).first();
  if (!row) throw new ApiError('User not found.', 404);
  return row;
}

async function adminAddUser(env, admin, payload) {
  const email = normalizeEmail(payload.email);
  const name = clean(payload.name).slice(0, 80);
  const stamp = nowStamp(env);
  const existing = await env.DB.prepare('SELECT id, active FROM users WHERE email = ?').bind(email).first();
  if (existing && Number(existing.active) === 1) throw new ApiError('That email is already on the list.');
  if (existing) {
    await env.DB.prepare('UPDATE users SET active = 1, deactivated_at = NULL, display_name = COALESCE(NULLIF(?, \'\'), display_name) WHERE id = ?').bind(name, existing.id).run();
    await audit(env, admin.id, 'USER_REACTIVATED', email);
    return { ok: true, message: 'User restored. Their old records are back.', user: mapAdminUser(await adminGetUser(env, existing.id)) };
  }
  await env.DB.prepare("INSERT INTO users (email, display_name, created_at, role, active, invited_by) VALUES (?, ?, ?, 'user', 1, ?)").bind(email, name, stamp, admin.email).run();
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  await seedSettings(env, row.id);
  await audit(env, admin.id, 'USER_INVITED', email);
  return { ok: true, message: 'User added.', user: mapAdminUser(await adminGetUser(env, row.id)) };
}

async function adminUpdateUser(env, admin, payload) {
  const row = await adminGetUser(env, payload.id);
  const email = payload.email !== undefined ? normalizeEmail(payload.email) : row.email;
  const name = payload.name !== undefined ? clean(payload.name).slice(0, 80) : (row.display_name || '');
  if (email !== row.email) {
    if (row.id === admin.id) throw new ApiError('You cannot change your own email here. It would lock you out.');
    const taken = await env.DB.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').bind(email, row.id).first();
    if (taken) throw new ApiError('Another user already has that email.');
  }
  await env.DB.prepare('UPDATE users SET email = ?, display_name = ? WHERE id = ?').bind(email, name, row.id).run();
  await audit(env, admin.id, 'USER_UPDATED', row.email + (email !== row.email ? ' -> ' + email : '') + (name !== (row.display_name || '') ? ' name=' + name : ''));
  return { ok: true, message: 'User updated.', user: mapAdminUser(await adminGetUser(env, row.id)) };
}

async function adminSetUserActive(env, admin, payload) {
  const row = await adminGetUser(env, payload.id);
  const active = payload.active === true || payload.active === 'true' || payload.active === 1;
  if (!active && row.id === admin.id) throw new ApiError('You cannot remove yourself.');
  if (!active && row.id === await ownerUserId(env)) throw new ApiError('The owner account cannot be removed.');
  if (active) {
    await env.DB.prepare('UPDATE users SET active = 1, deactivated_at = NULL WHERE id = ?').bind(row.id).run();
  } else {
    await env.DB.prepare('UPDATE users SET active = 0, deactivated_at = ? WHERE id = ?').bind(nowStamp(env), row.id).run();
  }
  await audit(env, admin.id, active ? 'USER_REACTIVATED' : 'USER_REMOVED', row.email);
  return { ok: true, message: active ? 'User restored.' : 'User removed. Their records are kept and come back if you restore them.', user: mapAdminUser(await adminGetUser(env, row.id)) };
}

async function adminSetUserAdmin(env, admin, payload) {
  const row = await adminGetUser(env, payload.id);
  const makeAdmin = payload.admin === true || payload.admin === 'true' || payload.admin === 1;
  if (row.id === await ownerUserId(env)) throw new ApiError('The owner is always an admin.');
  if (Number(row.active) !== 1) throw new ApiError('Restore this user first.');
  await env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(makeAdmin ? 'admin' : 'user', row.id).run();
  await audit(env, admin.id, makeAdmin ? 'USER_ADMIN_ON' : 'USER_ADMIN_OFF', row.email);
  return { ok: true, message: makeAdmin ? 'Now an admin.' : 'No longer an admin.', user: mapAdminUser(await adminGetUser(env, row.id)) };
}

// The admin opened an invite email for this user (the app opens Gmail; the server only records when).
async function adminMarkInvited(env, admin, payload) {
  const row = await adminGetUser(env, payload.id);
  await env.DB.prepare('UPDATE users SET invited_at = ? WHERE id = ?').bind(nowStamp(env), row.id).run();
  await audit(env, admin.id, row.invited_at ? 'USER_INVITE_RESENT' : 'USER_INVITE_SENT', row.email);
  return { ok: true, message: 'Invite marked as sent.', user: mapAdminUser(await adminGetUser(env, row.id)) };
}

// Approve (pending or denied), deny (pending only), or delete (denied only) an access request.
async function adminDecideRequest(env, admin, payload) {
  const email = normalizeEmail(payload.email);
  const decision = clean(payload.decision);
  const stamp = nowStamp(env);
  if (decision === 'delete') {
    const res = await env.DB.prepare("DELETE FROM requests WHERE email = ? AND status = 'denied'").bind(email).run();
    if (!(res.meta && res.meta.changes > 0)) throw new ApiError('That request is gone. Refresh the list.', 404);
    await audit(env, admin.id, 'REQUEST_DELETED', email);
    return { ok: true, message: 'Request deleted. If they sign in again, they can send a new one.' };
  }
  if (decision !== 'approve' && decision !== 'deny') throw new ApiError('Unknown decision.');
  const allowed = decision === 'approve' ? "('pending', 'denied')" : "('pending')";
  const req = await env.DB.prepare('SELECT * FROM requests WHERE email = ? AND status IN ' + allowed).bind(email).first();
  if (!req) throw new ApiError('That request is gone. Refresh the list.', 404);
  const name = (req.first + ' ' + req.last).trim();
  if (decision === 'deny') {
    await env.DB.prepare("UPDATE requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE email = ?").bind(stamp, admin.email, email).run();
    await audit(env, admin.id, 'REQUEST_DENIED', email);
    return { ok: true, message: 'Denied ' + name + '.' };
  }
  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    await env.DB.prepare("UPDATE users SET active = 1, deactivated_at = NULL, display_name = COALESCE(NULLIF(display_name, ''), ?) WHERE id = ?").bind(name, existing.id).run();
  } else {
    await env.DB.prepare("INSERT INTO users (email, display_name, created_at, role, active, invited_by) VALUES (?, ?, ?, 'user', 1, ?)").bind(email, name, stamp, admin.email).run();
    const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
    await seedSettings(env, row.id);
  }
  await env.DB.prepare("UPDATE requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE email = ?").bind(stamp, admin.email, email).run();
  await audit(env, admin.id, 'REQUEST_APPROVED', email);
  return { ok: true, message: 'Approved ' + name + '. They can open the app now.' };
}

/* ------------------------------------------------------------------ */
/* Request access (signed in, not on the list)                         */
/* ------------------------------------------------------------------ */

// Status of this email's request: '' (none, or approved before and later removed), 'pending' or 'denied'.
async function accessRequestStatus(env, email) {
  const row = await env.DB.prepare('SELECT status FROM requests WHERE email = ?').bind(email).first();
  return row && row.status !== 'approved' ? row.status : '';
}

async function notInvitedError(env, email) {
  const err = new ApiError('This email is not on the Bandito list yet.', 403, 'NOT_INVITED');
  err.email = email;
  err.requestStatus = await accessRequestStatus(env, email);
  return err;
}

// The email comes from the verified Access sign-in, so it can't be faked or mistyped.
// api-v1.6.0: each user's Share link carries their tag (/invite?r=tag). Made the first time they load the app.
async function ensureShareTag(env, user) {
  try {
    const row = await env.DB.prepare('SELECT share_tag FROM users WHERE id = ?').bind(user.id).first();
    if (row && row.share_tag) return row.share_tag;
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const tag = Array.from(bytes, (x) => 'abcdefghijkmnpqrstuvwxyz23456789'[x % 32]).join('');
    await env.DB.prepare('UPDATE users SET share_tag = ? WHERE id = ? AND share_tag IS NULL').bind(tag, user.id).run();
    const again = await env.DB.prepare('SELECT share_tag FROM users WHERE id = ?').bind(user.id).first();
    return (again && again.share_tag) || '';
  } catch (err) {
    return ''; // never block the app over a share tag
  }
}

// Who shared the link: the bt_ref cookie set by /invite?r=tag. Unknown or missing tag = nobody.
async function sharerFromCookie(env, request, email) {
  const tag = (String((request && request.headers.get('Cookie')) || '').match(/(?:^|;\s*)bt_ref=([a-z0-9]{6,16})/) || [])[1];
  if (!tag) return null;
  const row = await env.DB.prepare('SELECT email, display_name FROM users WHERE share_tag = ?').bind(tag).first();
  if (!row || row.email === email) return null;
  return { email: row.email, name: row.display_name || row.email };
}

async function submitAccessRequest(env, email, payload, request) {
  const tidy = (v) => clean(v).replace(/\s+/g, ' ').slice(0, 40);
  const first = tidy(payload.first);
  const last = tidy(payload.last);
  if (!first || !last) throw new ApiError('Enter your first and last name.');
  const status = await accessRequestStatus(env, email);
  const stamp = nowStamp(env);
  if (status === 'pending') {
    await env.DB.prepare('UPDATE requests SET first = ?, last = ? WHERE email = ?').bind(first, last, email).run();
    return { ok: true, requestStatus: 'pending', email: email };
  }
  if (status === 'denied') return { ok: true, requestStatus: 'denied', email: email };
  const sharer = await sharerFromCookie(env, request, email);
  await env.DB.prepare("INSERT INTO requests (email, first, last, status, created_at, ref_by) VALUES (?, ?, ?, 'pending', ?, ?) ON CONFLICT(email) DO UPDATE SET first = excluded.first, last = excluded.last, status = 'pending', created_at = excluded.created_at, decided_at = NULL, decided_by = NULL, notified_at = NULL, ref_by = excluded.ref_by")
    .bind(email, first, last, stamp, sharer ? sharer.email : null).run();
  await audit(env, null, 'REQUEST_SUBMITTED', email + ' ' + first + ' ' + last + (sharer ? ' shared by ' + sharer.email : ''));
  if (await alertAdmin(env, first + ' ' + last, email, sharer ? sharer.name : '')) {
    await env.DB.prepare('UPDATE requests SET notified_at = ? WHERE email = ?').bind(stamp, email).run();
  }
  return { ok: true, requestStatus: 'pending', email: email };
}

// Email the admin about a new request. Needs the EMAIL binding; returns false (never throws) if it fails.
async function alertAdmin(env, name, email, sharedBy) {
  if (!env.EMAIL) return false;
  try {
    await env.EMAIL.send({
      from: { name: 'Bandito Taxito', email: ALERT_FROM },
      to: ALERT_TO,
      subject: 'Bandito access request: ' + name,
      text: name + ' (' + email + ') asked for access to Bandito Taxito.' + (sharedBy ? '\nShared by ' + sharedBy + '.' : '') + '\n\nApprove or deny in the app: Settings > Users.\n' + APP_URL,
      html: '<p><b>' + escapeHtmlText(name) + '</b> (' + escapeHtmlText(email) + ') asked for access to Bandito Taxito.</p>' + (sharedBy ? '<p>Shared by <b>' + escapeHtmlText(sharedBy) + '</b>.</p>' : '') + '<p>Approve or deny in the app: <b>Settings &gt; Users</b>.</p><p><a href="' + APP_URL + '/">Open Bandito</a></p>'
    });
    return true;
  } catch (err) {
    console.log('BT_ALERT_EMAIL_FAILED ' + (err && err.message));
    return false;
  }
}

function escapeHtmlText(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function saveByType(env, user, type, payload) {
  type = clean(type);
  payload = payload || {};
  payload.syncSource = payload.syncSource || 'Cloudflare frontend';
  if (type === 'workLog') return saveWorkLog(env, user, payload);
  if (type === 'mileage') return saveMileage(env, user, payload);
  if (type === 'receipt') return saveReceipt(env, user, payload);
  if (type === 'notePhoto') return saveNotePhoto(env, user, payload);
  if (type === 'taxNote') return saveTaxNote(env, user, payload);
  if (type === 'income') return saveIncome(env, user, payload);
  if (type === 'taxPayment') return saveTaxPayment(env, user, payload);
  if (type === 'feedback') return saveFeedback(env, null, user, payload);
  throw new ApiError('Unknown save type: ' + type);
}

async function syncQueuedItems(env, ctx, user, items) {
  items = Array.isArray(items) ? items : [];
  const results = [];
  for (const item of items) {
    try {
      const payload = (item && item.payload) || {};
      payload.syncSource = 'Offline queue';
      const type = item && item.type;
      if (type === 'feedback') results.push(await saveFeedback(env, ctx, user, payload));
      else results.push(await saveByType(env, user, type, payload));
    } catch (err) {
      results.push({ ok: false, message: err instanceof ApiError ? err.message : 'Save failed.' });
    }
  }
  await audit(env, user.id, 'SYNC_QUEUE', 'Items: ' + items.length);
  const failed = results.filter((r) => !r || r.ok === false).length;
  return { ok: true, results: results, saved: results.length - failed, failed: failed };
}

/* ------------------------------------------------------------------ */
/* Saves                                                               */
/* ------------------------------------------------------------------ */

// Inserts a record; if the same ID was already saved (a retried save), it is
// left alone and reported as a duplicate instead of creating a second copy.
// Checkbox values are stored as 'Yes' or blank.
function yesOrBlank(value) {
  return value === true || clean(value).toLowerCase() === 'yes' ? 'Yes' : '';
}

async function insertRecord(env, table, row) {
  const cols = Object.keys(row);
  const sql = 'INSERT INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ') ON CONFLICT DO NOTHING';
  const res = await env.DB.prepare(sql).bind(...cols.map((c) => dbValue(row[c]))).run();
  return { duplicate: !(res.meta && res.meta.changes > 0) };
}

// Work time blocks: a reopened work log keeps every start/end pair in one record.
function workBlocks(row) {
  const parsed = parseJsonSafe(row && row.time_blocks, null);
  if (Array.isArray(parsed) && parsed.length) return parsed.filter((b) => b && b.start);
  return row && row.start_time ? [{ start: row.start_time, end: row.end_time || '' }] : [];
}

function blocksHours(blocks) {
  let total = 0;
  let any = false;
  blocks.forEach((b) => {
    const h = calculateHours(b.start, b.end);
    if (h !== '') { total += Number(h); any = true; }
  });
  return any ? Math.round(total * 100) / 100 : '';
}

// Adds a new time block to an existing work log (call-back after closing it).
async function reopenWorkLog(env, user, payload, row) {
  const blocks = workBlocks(row);
  const start = clean(payload.startTime);
  const end = clean(payload.endTime);
  const already = blocks.some((b) => b.start === start && b.end === end);
  if (!already) blocks.push({ start: start, end: end });
  blocks.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const hours = blocksHours(blocks);
  const performed = clean(payload.workPerformed);
  const workPerformed = performed && performed !== clean(row.work_performed)
    ? [clean(row.work_performed), performed].filter(Boolean).join(' | ')
    : clean(row.work_performed);
  const payType = clean(row.pay_type || payload.payType || 'Day rate');
  const estimatedPay = calculateEstimatedPay(payType, row.billable_days === null ? '' : row.billable_days, row.rate === null ? '' : row.rate, hours);
  await env.DB.prepare('UPDATE work_log SET start_time = ?, end_time = ?, hours = ?, time_blocks = ?, status = ?, work_performed = ?, estimated_pay = ?, updated_at = ?, updated_source = ? WHERE user_id = ? AND entry_id = ?')
    .bind(dbValue(blocks[0].start), dbValue(blocks[blocks.length - 1].end), dbValue(hours), JSON.stringify(blocks), dbValue(clean(payload.status || 'Complete')),
      dbValue(workPerformed), dbValue(estimatedPay), nowStamp(env), 'Reopened', user.id, row.entry_id).run();
  await audit(env, user.id, already ? 'REOPEN_WORK_LOG_DUPLICATE' : 'REOPEN_WORK_LOG', row.entry_id);
  return { ok: true, id: row.entry_id, reopened: true, duplicate: already, message: 'Time added to the same work log.' };
}

// After a Logbook edit of a work log's times, keep blocks, hours and pay in step.
async function syncWorkTimesAfterEdit(env, user, id, updates) {
  const row = await env.DB.prepare('SELECT * FROM work_log WHERE user_id = ? AND entry_id = ?').bind(user.id, id).first();
  if (!row) return;
  let blocks = workBlocks(row);
  const parsed = parseJsonSafe(row.time_blocks, null);
  if (!Array.isArray(parsed) || parsed.length <= 1 || !blocks.length) {
    blocks = row.start_time ? [{ start: row.start_time, end: row.end_time || '' }] : [];
  } else {
    blocks[0].start = row.start_time || blocks[0].start;
    blocks[blocks.length - 1].end = row.end_time || blocks[blocks.length - 1].end;
  }
  const hoursGiven = Object.prototype.hasOwnProperty.call(updates, 'hours') && clean(updates.hours) !== '';
  const hours = hoursGiven ? toNumber(updates.hours) : blocksHours(blocks);
  const estimatedPay = calculateEstimatedPay(row.pay_type, row.billable_days === null ? '' : row.billable_days, row.rate === null ? '' : row.rate, hours);
  await env.DB.prepare('UPDATE work_log SET time_blocks = ?, hours = ?, estimated_pay = ? WHERE user_id = ? AND entry_id = ?')
    .bind(blocks.length ? JSON.stringify(blocks) : null, dbValue(hours), dbValue(estimatedPay), user.id, id).run();
}

async function saveWorkLog(env, user, payload) {
  payload = payload || {};
  const reopenId = validRecordId(payload.reopenEntryId);
  if (reopenId) {
    const row = await env.DB.prepare('SELECT * FROM work_log WHERE user_id = ? AND entry_id = ?' + NOT_DELETED).bind(user.id, reopenId).first();
    if (row) return reopenWorkLog(env, user, payload, row);
  }
  const entryId = validRecordId(payload.entryId) || makeId('WORK');
  const startOdo = toNumber(payload.startOdometer);
  const endOdo = toNumber(payload.endOdometer);
  const miles = payload.miles !== undefined && payload.miles !== '' ? toNumber(payload.miles) : calculateMiles(startOdo, endOdo);
  const hours = calculateHours(payload.startTime, payload.endTime);
  const payType = clean(payload.payType || 'Day rate');
  const billableDays = payload.billableDays !== undefined && payload.billableDays !== ''
    ? toNumber(payload.billableDays)
    : calculateBillableDays(payload.workStartDate || payload.workDate, payload.workEndDate || payload.workDate);
  const rate = toNumber(payload.rate || payload.dayRate);
  const estimatedPay = calculateEstimatedPay(payType, billableDays, rate, hours);

  const result = await insertRecord(env, 'work_log', {
    user_id: user.id, entry_id: entryId, timestamp: nowStamp(env),
    client: clean(payload.client), site: clean(payload.site), work_date: clean(payload.workDate),
    start_time: clean(payload.startTime), end_time: clean(payload.endTime), hours: hours,
    status: clean(payload.status || 'Complete'), work_performed: clean(payload.workPerformed), notes: clean(payload.notes),
    start_odometer: startOdo, end_odometer: endOdo, miles: miles, ready_for_report: clean(payload.readyForReport || 'No'),
    photo_urls: clean(payload.photoUrls), receipt_urls: clean(payload.receiptUrls), created_by: clean(payload.createdBy || user.email),
    sync_source: clean(payload.syncSource || 'Online'), pay_type: payType,
    work_span: clean(payload.workSpan || 'Single-day'),
    work_start_date: clean(payload.workStartDate || payload.workDate),
    work_end_date: clean(payload.workEndDate || payload.workDate),
    billable_days: billableDays, rate: rate, estimated_pay: estimatedPay,
    time_blocks: payload.startTime ? JSON.stringify([{ start: clean(payload.startTime), end: clean(payload.endTime) }]) : ''
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_WORK_LOG_DUPLICATE' : 'SAVE_WORK_LOG', entryId);
  return { ok: true, id: entryId, duplicate: result.duplicate, message: 'Work log saved.' };
}

async function saveMileage(env, user, payload) {
  payload = payload || {};
  const mileageId = validRecordId(payload.mileageId) || makeId('MILE');
  const startOdo = toNumber(payload.startOdometer);
  const endOdo = toNumber(payload.endOdometer);
  const miles = payload.miles !== undefined && payload.miles !== '' ? toNumber(payload.miles) : calculateMiles(startOdo, endOdo);
  const status = endOdo === '' ? 'Open' : 'Complete';

  const result = await insertRecord(env, 'mileage', {
    user_id: user.id, mileage_id: mileageId, timestamp: nowStamp(env),
    client: clean(payload.client), site: clean(payload.site), trip_date: clean(payload.tripDate),
    start_odometer: startOdo, end_odometer: endOdo, miles: miles,
    from_place: clean(payload.from), to_place: clean(payload.to),
    purpose: clean(payload.purpose || 'Business/job travel'),
    reimbursed: clean(payload.reimbursed || 'No'), notes: clean(payload.notes),
    sync_source: clean(payload.syncSource || 'Online'), status: status
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_MILEAGE_DUPLICATE' : 'SAVE_MILEAGE', mileageId);
  return { ok: true, id: mileageId, status: status, duplicate: result.duplicate, message: status === 'Open' ? 'Mileage trip started.' : 'Mileage saved.' };
}

async function saveReceipt(env, user, payload) {
  payload = payload || {};
  const receiptId = validRecordId(payload.receiptId) || makeId('RCPT');

  const existing = await env.DB.prepare('SELECT receipt_id, file_url FROM receipts WHERE user_id = ? AND receipt_id = ?').bind(user.id, receiptId).first();
  if (existing) {
    await audit(env, user.id, 'SAVE_RECEIPT_DUPLICATE', receiptId);
    return { ok: true, id: receiptId, fileUrl: existing.file_url || '', duplicate: true, message: 'Receipt saved.' };
  }

  let fileUrl = clean(payload.fileUrl);
  let files = Array.isArray(payload.files) ? payload.files : [];
  if (!files.length && payload.file) files = [payload.file];
  files = files.filter((f) => f && f.base64Data);
  if (files.length) {
    const urls = [];
    for (let i = 0; i < files.length; i++) {
      const suffix = files.length > 1 ? '-' + (i + 1) : '';
      urls.push(await saveBase64File(env, user, files[i], 'receipts', receiptId + suffix));
    }
    fileUrl = urls.join('\n');
  }

  const result = await insertRecord(env, 'receipts', {
    user_id: user.id, receipt_id: receiptId, timestamp: nowStamp(env),
    client: clean(payload.client), site: clean(payload.site), receipt_date: clean(payload.receiptDate),
    vendor: clean(payload.vendor), amount: toNumber(payload.amount), category: clean(payload.category),
    reimbursable: clean(payload.reimbursable || 'Unknown'), paid_by: '', notes: clean(payload.notes),
    file_url: fileUrl, ai_status: clean(payload.aiStatus || 'Manual entry'), sync_source: clean(payload.syncSource || 'Online'),
    invoice_number: clean(payload.invoiceNumber), subtotal: toNumber(payload.subtotal), sales_tax: toNumber(payload.salesTax),
    payment_method: normalizeReceiptPaymentMethod(payload.paymentMethod),
    card_last4: clean(payload.cardLast4).replace(/\D/g, '').slice(-4),
    track_only: yesOrBlank(payload.trackOnly),
    asset_id: validRecordId(payload.assetId) || ''
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_RECEIPT_DUPLICATE' : 'SAVE_RECEIPT', receiptId);
  return { ok: true, id: receiptId, fileUrl: fileUrl, duplicate: result.duplicate, message: 'Receipt saved.' };
}

async function saveNotePhoto(env, user, payload) {
  payload = payload || {};
  const noteId = validRecordId(payload.noteId) || makeId('NOTE');

  const existing = await env.DB.prepare('SELECT note_id, file_url FROM notes WHERE user_id = ? AND note_id = ?').bind(user.id, noteId).first();
  if (existing) {
    await audit(env, user.id, 'SAVE_NOTE_PHOTO_DUPLICATE', noteId);
    return { ok: true, id: noteId, fileUrl: existing.file_url || '', duplicate: true, message: 'Note/photo saved.' };
  }

  let fileUrl = clean(payload.fileUrl);
  if (payload.file && payload.file.base64Data) {
    fileUrl = await saveBase64File(env, user, payload.file, 'photos', noteId);
  }

  const result = await insertRecord(env, 'notes', {
    user_id: user.id, note_id: noteId, timestamp: nowStamp(env),
    client: clean(payload.client), site: clean(payload.site), note_date: clean(payload.noteDate),
    type: clean(payload.type || 'Note'), note: clean(payload.note), file_url: fileUrl,
    status: clean(payload.status || 'Open'), sync_source: clean(payload.syncSource || 'Online')
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_NOTE_PHOTO_DUPLICATE' : 'SAVE_NOTE_PHOTO', noteId);
  return { ok: true, id: noteId, fileUrl: fileUrl, duplicate: result.duplicate, message: 'Note/photo saved.' };
}

async function saveTaxNote(env, user, payload) {
  payload = payload || {};
  const taxEventId = validRecordId(payload.taxEventId) || makeId('TAX');
  const result = await insertRecord(env, 'tax_notes', {
    user_id: user.id, tax_event_id: taxEventId, timestamp: nowStamp(env),
    event_date: clean(payload.eventDate), type: clean(payload.type || 'Tax Review'),
    amount: toNumber(payload.amount), notes: clean(payload.notes), status: clean(payload.status || 'Open')
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_TAX_NOTE_DUPLICATE' : 'SAVE_TAX_NOTE', taxEventId);
  return { ok: true, id: taxEventId, duplicate: result.duplicate, message: 'Tax note saved.' };
}

function pickChoice(value, list, fallback) {
  const s = clean(value);
  const hit = list.find((x) => x.toLowerCase() === s.toLowerCase());
  return hit !== undefined ? hit : fallback;
}

function cleanState(value) {
  const s = clean(value).toUpperCase().replace(/[^A-Z]/g, '');
  return s.length === 2 ? s : '';
}

function cleanTaxYear(value) {
  const n = Math.round(Number(value));
  return n >= 2000 && n <= 2100 ? n : '';
}

function requireAmount(value) {
  const n = toNumber(value);
  if (n === '' || !(n > 0)) throw new ApiError('Enter an amount greater than 0.');
  return roundMoney(n);
}

async function saveIncome(env, user, payload) {
  payload = payload || {};
  const incomeId = validRecordId(payload.incomeId) || makeId('INC');
  const result = await insertRecord(env, 'income', {
    user_id: user.id, income_id: incomeId, timestamp: nowStamp(env),
    paid_date: clean(payload.paidDate) || dateKey(new Date(), env), payer: clean(payload.payer),
    amount: requireAmount(payload.amount),
    method: pickChoice(payload.method, INCOME_METHODS, 'Other'),
    form_1099: pickChoice(payload.form1099, FORM_1099_VALUES, 'Not sure'),
    work_entry_id: validRecordId(payload.workEntryId) || '',
    notes: clean(payload.notes), sync_source: clean(payload.syncSource || 'Online')
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_INCOME_DUPLICATE' : 'SAVE_INCOME', incomeId);
  return { ok: true, id: incomeId, duplicate: result.duplicate, message: 'Income saved.' };
}

async function saveTaxPayment(env, user, payload) {
  payload = payload || {};
  const paymentId = validRecordId(payload.paymentId) || makeId('TXP');
  const agency = pickChoice(payload.agency, TAX_AGENCIES, 'Federal');
  const paidDate = clean(payload.paidDate) || dateKey(new Date(), env);
  const result = await insertRecord(env, 'tax_payments', {
    user_id: user.id, payment_id: paymentId, timestamp: nowStamp(env),
    paid_date: paidDate, amount: requireAmount(payload.amount), agency: agency,
    state: agency === 'State' ? cleanState(payload.state) : '',
    tax_year: cleanTaxYear(payload.taxYear) || Number(paidDate.slice(0, 4)) || '',
    period: pickChoice(payload.period, TAX_PERIODS, 'Other'),
    notes: clean(payload.notes), sync_source: clean(payload.syncSource || 'Online')
  });
  await audit(env, user.id, result.duplicate ? 'SAVE_TAX_PAYMENT_DUPLICATE' : 'SAVE_TAX_PAYMENT', paymentId);
  return { ok: true, id: paymentId, duplicate: result.duplicate, message: 'Tax payment saved.' };
}

// Tax profile: a few per-user settings. Blank clears a value. Audit records which fields changed, never the values.
async function saveTaxProfile(env, user, payload) {
  payload = payload || {};
  const values = {};
  if ('filingStatus' in payload) values.filingStatus = pickChoice(payload.filingStatus, FILING_STATUSES, '');
  if ('state' in payload) values.state = cleanState(payload.state);
  ['w2Wages', 'w2Withholding'].forEach((k) => {
    if (!(k in payload)) return;
    const n = toNumber(payload[k]);
    if (n !== '' && n < 0) throw new ApiError('W-2 amounts cannot be negative.');
    values[k] = n === '' ? '' : String(roundMoney(n));
  });
  if ('reservePercent' in payload) {
    const n = toNumber(payload.reservePercent);
    if (n === '' || n < 0 || n > 60) throw new ApiError('Set-aside % must be between 0 and 60.');
    values.reservePercent = String(n);
  }
  const keys = Object.keys(values);
  if (!keys.length) throw new ApiError('Nothing to save.');
  const upsert = 'INSERT INTO settings (user_id, key, value, notes) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value';
  const stmts = keys.map((k) => env.DB.prepare(upsert).bind(user.id, TAX_PROFILE_KEYS[k], values[k], 'Tax profile (user-entered).'));
  if ('filledFrom' in payload) {
    // Only known fields and form names are kept. Fields the user edited are simply left out by the app.
    const src = (payload.filledFrom && typeof payload.filledFrom === 'object') ? payload.filledFrom : {};
    const kept = {};
    ['filingStatus', 'state', 'w2Wages', 'w2Withholding'].forEach((k) => {
      const form = pickChoice(src[k], ['W-2', 'W-4'], '');
      if (form) kept[k] = form;
    });
    stmts.push(env.DB.prepare(upsert).bind(user.id, TAX_FILLED_FROM_KEY, JSON.stringify(kept), 'Tax profile fields filled from a form photo.'));
  }
  await env.DB.batch(stmts);
  await audit(env, user.id, 'SAVE_TAX_PROFILE', keys.join(','));
  return { ok: true, message: 'Tax profile saved.', settings: await getSettings(env, user) };
}

function parseAssets(raw) {
  const list = parseJsonSafe(raw, []);
  return (Array.isArray(list) ? list : []).filter((a) => a && a.id && a.name);
}

// Add an asset (no id) or change one (id + any of name, use, active).
async function saveAsset(env, user, payload) {
  payload = payload || {};
  const s = await getSettings(env, user);
  const list = parseAssets(s[ASSETS_KEY]);
  const id = clean(payload.id);
  let asset = id ? list.find((a) => a.id === id) : null;
  if (id && !asset) throw new ApiError('Asset not found.', 404);
  if (!asset) {
    if (list.length >= MAX_ASSETS) throw new ApiError('That is the most assets one account can hold.');
    asset = { id: makeId('AST'), name: '', use: 'Personal', active: true };
    list.push(asset);
  }
  if (!id || 'name' in payload) {
    const name = clean(payload.name).replace(/\s+/g, ' ').slice(0, 60);
    if (!name) throw new ApiError('Enter a name.');
    const dupe = list.find((a) => a !== asset && a.name.toLowerCase() === name.toLowerCase());
    if (dupe) throw new ApiError(dupe.active === false ? 'You already have "' + dupe.name + '" (hidden). Tap Show to use it again.' : 'You already have "' + dupe.name + '".');
    asset.name = name;
  }
  if ('use' in payload) asset.use = pickChoice(payload.use, ASSET_USES, 'Personal');
  if ('active' in payload) asset.active = payload.active !== false;
  const value = JSON.stringify(list);
  await env.DB.prepare('INSERT INTO settings (user_id, key, value, notes) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value')
    .bind(user.id, ASSETS_KEY, value, 'My assets list for receipts.').run();
  await audit(env, user.id, 'SAVE_ASSET', asset.id);
  return { ok: true, id: asset.id, message: 'Saved.', settings: Object.assign({}, s, { [ASSETS_KEY]: value }) };
}

// Year-end: merge one tax year's changes into the yearEnd settings value. Only known keys are kept.
async function saveYearEnd(env, user, payload) {
  payload = payload || {};
  const year = cleanTaxYear(payload.year);
  if (!year) throw new ApiError('Pick a tax year.');
  const s = await getSettings(env, user);
  let all = {};
  try { all = JSON.parse(s[YEAR_END_KEY] || '{}') || {}; } catch (e) { all = {}; }
  if (typeof all !== 'object' || Array.isArray(all)) all = {};
  const cur = (all[year] && typeof all[year] === 'object') ? all[year] : {};
  const docs = (cur.docs && typeof cur.docs === 'object') ? cur.docs : {};
  const changes = (cur.changes && typeof cur.changes === 'object') ? cur.changes : {};
  const touched = [];
  if (payload.docs && typeof payload.docs === 'object') {
    YEAR_END_DOCS.forEach((k) => {
      if (!(k in payload.docs)) return;
      docs[k] = pickChoice(payload.docs[k], YEAR_END_DOC_STATUS, '');
      touched.push('doc:' + k);
    });
  }
  if (payload.changes && typeof payload.changes === 'object') {
    YEAR_END_CHANGES.forEach((k) => {
      if (!(k in payload.changes)) return;
      changes[k] = pickChoice(payload.changes[k], YEAR_END_ANSWERS, '');
      touched.push('change:' + k);
    });
  }
  const next = { docs: docs, changes: changes };
  next.note = 'note' in payload ? clean(payload.note).slice(0, 500) : clean(cur.note || '');
  if ('note' in payload) touched.push('note');
  next.changesDone = 'changesDone' in payload ? !!payload.changesDone : !!cur.changesDone;
  next.prompt = 'prompt' in payload ? pickChoice(payload.prompt, ['', 'skip'], '') : pickChoice(cur.prompt, ['', 'skip'], '');
  if ('prompt' in payload) touched.push('prompt');
  ['odoStart', 'odoEnd'].forEach((k) => {
    let v = k in payload ? toNumber(payload[k]) : (cur[k] === undefined ? '' : cur[k]);
    if (v !== '' && (!(v >= 0) || v > 2000000)) throw new ApiError('Odometer must be a number up to 2,000,000.');
    next[k] = v === '' ? '' : Math.round(v);
    if (k in payload) touched.push(k);
  });
  all[year] = next;
  // Keep the 6 most recent tax years.
  Object.keys(all).map(Number).filter((y) => !(y > 0)).forEach((y) => delete all[y]);
  Object.keys(all).sort().reverse().slice(6).forEach((y) => delete all[y]);
  await env.DB.prepare('INSERT INTO settings (user_id, key, value, notes) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value')
    .bind(user.id, YEAR_END_KEY, JSON.stringify(all), 'Year-end documents checklist (statuses only).').run();
  await audit(env, user.id, 'SAVE_YEAR_END', year + ' ' + touched.join(','));
  const settings = Object.assign({}, s, { [YEAR_END_KEY]: JSON.stringify(all) });
  return { ok: true, message: 'Saved.', settings: settings };
}

// Read-only totals for the set-aside estimate: this tax year and the one before.
// Expenses = receipts not marked reimbursable or tracking only; business miles = mileage not marked reimbursed.
async function getTaxEstimateData(env, user, payload) {
  payload = payload || {};
  const year = cleanTaxYear(payload.year) || Number(dateKey(new Date(), env).slice(0, 4));
  const yr = (value) => Number(String(dateKey(value, env) || '').slice(0, 4));
  const blank = () => ({ income: 0, incomeCount: 0, expenses: 0, vehicleCosts: 0, miles: 0, lastDate: '' });
  const out = { year: year, today: dateKey(new Date(), env), current: blank(), prior: blank(), payments: [], payers: [] };
  const pick = (y) => (y === year ? out.current : (y === year - 1 ? out.prior : null));
  const payers = {};
  (await allRows(env, user, 'income')).forEach((r) => {
    const t = pick(yr(r.paid_date || r.timestamp));
    if (!t) return;
    const amt = Number(r.amount) || 0;
    t.income += amt; t.incomeCount += 1;
    const d = dateKey(r.paid_date || r.timestamp, env);
    if (d > t.lastDate) t.lastDate = d;
    if (t === out.prior) { const k = clean(r.payer) || 'Unknown'; payers[k] = (payers[k] || 0) + amt; }
  });
  (await allRows(env, user, 'receipts')).forEach((r) => {
    const t = pick(yr(r.receipt_date || r.timestamp));
    if (!t || yesOrBlank(r.track_only) || clean(r.reimbursable).toLowerCase() === 'yes') return;
    t.expenses += Number(r.amount) || 0;
    if (VEHICLE_COST_CATEGORIES.indexOf(clean(r.category)) !== -1) t.vehicleCosts += Number(r.amount) || 0;
  });
  (await allRows(env, user, 'mileage')).forEach((r) => {
    const t = pick(yr(r.trip_date || r.timestamp));
    if (t && clean(r.reimbursed).toLowerCase() !== 'yes') t.miles += Number(r.miles) || 0;
  });
  (await allRows(env, user, 'tax_payments')).forEach((r) => {
    const ty = Number(r.tax_year) || yr(r.paid_date || r.timestamp);
    if (ty !== year && ty !== year - 1) return;
    out.payments.push({ taxYear: ty, agency: v(r.agency), period: v(r.period), amount: Number(r.amount) || 0, paidDate: dateKey(r.paid_date || r.timestamp, env) });
  });
  [out.current, out.prior].forEach((t) => { t.income = roundMoney(t.income) || 0; t.expenses = roundMoney(t.expenses) || 0; t.vehicleCosts = roundMoney(t.vehicleCosts) || 0; t.miles = Math.round(t.miles * 10) / 10; });
  out.payers = Object.keys(payers).map((k) => ({ payer: k, total: roundMoney(payers[k]) || 0 })).sort((a, b) => b.total - a.total).slice(0, 12);
  return out;
}

// Recent work entries for "Pick a work entry" on the Income form (last 25, newest first).
async function getWorkForIncome(env, user) {
  const linked = new Set((await allRows(env, user, 'income')).map((r) => clean(r.work_entry_id)).filter(Boolean));
  return (await allRows(env, user, 'work_log')).map(mapWork)
    .sort((a, b) => String(b.workEndDate || b.date || b.timestamp).localeCompare(String(a.workEndDate || a.date || a.timestamp)))
    .slice(0, 25)
    .map((w) => ({ id: w.id, client: w.client, site: w.site, date: w.date, workStartDate: w.workStartDate, workEndDate: w.workEndDate,
      billableDays: w.billableDays, hours: w.hours, rate: w.rate, payType: w.payType, estimatedPay: w.estimatedPay, linked: linked.has(w.id) }));
}

function cleanAdjustments(list) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map((a) => {
    a = a || {};
    const kind = pickChoice(a.kind, ['percent', 'amount'], 'amount');
    let value = toNumber(a.value);
    if (value === '') value = 0;
    if (kind === 'percent') value = Math.max(-100, Math.min(500, Math.round(value * 10) / 10));
    else value = Math.max(-10000000, Math.min(10000000, Math.round(value * 100) / 100));
    return { label: clean(a.label).slice(0, 80), kind: kind, value: value };
  }).filter((a) => a.label || a.value);
}

async function saveTaxPlan(env, user, payload) {
  payload = payload || {};
  const year = cleanTaxYear(payload.year);
  if (!year) throw new ApiError('Pick a tax year.');
  const s = await getSettings(env, user);
  let all = {};
  try { all = JSON.parse(s[TAX_PLAN_KEY] || '{}') || {}; } catch (e) { all = {}; }
  if (typeof all !== 'object' || Array.isArray(all)) all = {};
  const cur = (all[year] && typeof all[year] === 'object') ? all[year] : {};
  const next = Object.assign({}, cur);
  const money = (k, label) => {
    if (!(k in payload)) return;
    const n = toNumber(payload[k]);
    if (n !== '' && (n < 0 || n > 100000000)) throw new ApiError(label + ' must be 0 or more.');
    next[k] = n === '' ? '' : roundMoney(n);
  };
  money('base', 'Expected income');
  money('priorTax', 'Last year\'s total tax');
  if ('adjustments' in payload) next.adjustments = cleanAdjustments(payload.adjustments);
  if ('note' in payload) next.note = clean(payload.note).slice(0, 500);
  if ('highAgi' in payload) next.highAgi = !!payload.highAgi;
  all[year] = next;
  Object.keys(all).sort().reverse().slice(6).forEach((y) => delete all[y]);
  await env.DB.prepare('INSERT INTO settings (user_id, key, value, notes) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value')
    .bind(user.id, TAX_PLAN_KEY, JSON.stringify(all), 'Set-aside estimate plan (user-entered).').run();
  await audit(env, user.id, 'SAVE_TAX_PLAN', String(year));
  return { ok: true, message: 'Saved.', settings: Object.assign({}, s, { [TAX_PLAN_KEY]: JSON.stringify(all) }) };
}

// AI turns plain-English changes ("losing Rig 7 in June, 2 extra hitches") into adjustments.
// It never returns a total or a tax amount; the app adds the adjustments up and the user confirms them.
async function parseIncomeChanges(env, user, payload) {
  payload = payload || {};
  const text = clean(payload.text).slice(0, 800);
  if (!text) throw new ApiError('Type what is changing this year.');
  const base = roundMoney(toNumber(payload.base)) || 0;
  const payers = (Array.isArray(payload.payers) ? payload.payers : []).slice(0, 12)
    .map((p) => ({ payer: clean(p && p.payer).slice(0, 60), total: roundMoney(toNumber(p && p.total)) || 0 }));
  try {
    const prompt = [
      'You help a self-employed US worker estimate this year\'s income from last year\'s.',
      'Last year\'s logged income total: $' + base + '.',
      'Last year by payer (JSON): ' + JSON.stringify(payers) + '.',
      'The user describes what will change this year:  + text.replace(/"""/g, ) + .',
      'Turn each change into one adjustment to last year\'s total. Return one JSON object only, no markdown: {"adjustments":[{"label":"","kind":"amount","value":0}],"questions":""}.',
      'kind "percent" = percent change applied to last year\'s total (use for raises or cuts to all income); kind "amount" = dollars added (positive) or removed (negative).',
      'For a lost payer, remove the share of that payer\'s total for the months lost (e.g. lost in June = about 7/12 of their year). For extra hitches or jobs, use any day rate or amount the user gives; if none is given, estimate from last year\'s totals and say so in the label.',
      'label: short plain description, max 60 characters, like "Lose Rig 7 from June (about 7/12)".',
      'questions: one short sentence asking for anything missing that would change the numbers a lot, otherwise empty string.',
      'Never return a total, a tax amount or advice.'
    ].join(' ');
    const raw = await callGeminiJson(env, readerModel(env), [], prompt);
    await audit(env, user.id, 'PARSE_INCOME_CHANGES', String((raw.adjustments || []).length || 0));
    return { ok: true, adjustments: cleanAdjustments(raw.adjustments), questions: cleanAiText(raw.questions, 200) };
  } catch (err) {
    const m = String((err && err.message) || err);
    console.log('BT_PARSE_CHANGES_FAILED ' + m.slice(0, 200));
    return { ok: false, message: readerErrorText(m, 'changes') };
  }
}

async function saveFeedback(env, ctx, user, payload) {
  payload = payload || {};
  if (!clean(payload.message)) throw new ApiError('Feedback message is required.');
  const feedbackId = validRecordId(payload.feedbackId) || makeId('FDBK');
  const result = await insertRecord(env, 'feedback', {
    user_id: user.id, feedback_id: feedbackId, timestamp: nowStamp(env),
    type: clean(payload.type || 'Suggestion'), message: clean(payload.message),
    contact: clean(payload.contact), app_version: clean(payload.appVersion),
    page_url: clean(payload.pageUrl), user_agent: clean(payload.userAgent),
    sync_source: clean(payload.syncSource || 'Online'), status: clean(payload.status || 'New')
  });
  await audit(env, user.id, 'SAVE_FEEDBACK', feedbackId);
  if (!result.duplicate) {
    const send = notifyFeedback(env, user, feedbackId, payload);
    if (ctx) ctx.waitUntil(send); else await send;
  }
  return { ok: true, id: feedbackId, duplicate: result.duplicate, message: 'Feedback saved.' };
}

// Emails new feedback to the owner when the email binding is set up.
// Without it, feedback is still saved; only the email is skipped.
async function notifyFeedback(env, user, feedbackId, payload) {
  if (!env.FEEDBACK_EMAIL || !env.FEEDBACK_TO || !env.FEEDBACK_FROM) return;
  try {
    const { EmailMessage } = await import('cloudflare:email');
    const type = clean(payload.type || 'Suggestion');
    const subject = '[Bandito Taxito] New ' + type + ' feedback';
    const lines = [
      'Bandito Taxito feedback received.', '',
      'Feedback ID: ' + feedbackId,
      'Submitted: ' + nowStamp(env),
      'From user: ' + user.email,
      'Type: ' + type,
      'Contact: ' + (clean(payload.contact) || 'Not provided'),
      'App Version: ' + (clean(payload.appVersion) || 'Not provided'),
      'Sync Source: ' + clean(payload.syncSource || 'Online'), '',
      'Message:', clean(payload.message), '',
      'Page URL:', clean(payload.pageUrl) || 'Not provided', '',
      'User Agent:', clean(payload.userAgent) || 'Not provided'
    ];
    const raw = [
      'From: Bandito Taxito <' + env.FEEDBACK_FROM + '>',
      'To: ' + env.FEEDBACK_TO,
      'Subject: ' + subject.replace(/[\r\n]+/g, ' '),
      'Message-ID: <' + crypto.randomUUID() + '@' + String(env.FEEDBACK_FROM).split('@')[1] + '>',
      'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      lines.join('\r\n')
    ].join('\r\n');
    await env.FEEDBACK_EMAIL.send(new EmailMessage(env.FEEDBACK_FROM, env.FEEDBACK_TO, raw));
    await audit(env, user.id, 'SEND_FEEDBACK_EMAIL', feedbackId);
  } catch (err) {
    await audit(env, user.id, 'SEND_FEEDBACK_EMAIL_FAILED', feedbackId + ': ' + String(err && err.message || err).slice(0, 200));
  }
}

/* ------------------------------------------------------------------ */
/* Files (R2, private to each user)                                    */
/* ------------------------------------------------------------------ */

async function saveBase64File(env, user, filePayload, folder, idPrefix) {
  const safeName = cleanFileName(filePayload.name || idPrefix || 'upload');
  const contentType = clean(filePayload.mimeType) || 'application/octet-stream';
  const bytes = base64ToBytes(String(filePayload.base64Data).replace(/^data:[^,]+,/, '').replace(/\s/g, ''));
  if (!bytes.length) throw new ApiError('Uploaded file is empty.');
  if (bytes.length > 15 * 1024 * 1024) throw new ApiError('File is too large (15 MB max).');
  const key = 'u/' + user.id + '/' + folder + '/' + cleanFileName(idPrefix) + '_' + safeName;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: contentType } });
  return '/api/file/' + key;
}

async function serveFile(env, user, key) {
  if (!key.startsWith('u/' + user.id + '/') || key.indexOf('..') !== -1) {
    return json({ ok: false, message: 'File not found.' }, 404);
  }
  const obj = await env.FILES.get(key);
  if (!obj) return json({ ok: false, message: 'File not found.' }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('Cache-Control', 'private, max-age=3600');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(obj.body, { headers });
}

/* ------------------------------------------------------------------ */
/* Logbook edit / delete / restore                                     */
/* ------------------------------------------------------------------ */

function logbookConfig(type, id) {
  type = clean(type).toLowerCase();
  id = clean(id);
  const config = LOGBOOK_TYPES[type];
  if (!config) throw new ApiError('Unsupported logbook entry type.');
  if (!id) throw new ApiError('Record ID is required.');
  return { type, id, config };
}

async function updateLogbookEntry(env, user, payload) {
  payload = payload || {};
  const { type, id, config } = logbookConfig(payload.type, payload.id);
  const updates = payload.updates || {};
  const sets = [];
  const values = [];
  for (const key of Object.keys(config.fields)) {
    if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
    let value = config.numberFields.indexOf(key) !== -1 ? toNumber(updates[key]) : clean(updates[key]);
    if (config.choices && config.choices[key]) {
      value = pickChoice(value, config.choices[key], null);
      if (value === null) throw new ApiError('Pick one of the listed options.');
    }
    if (config.required && config.required.indexOf(key) !== -1) value = requireAmount(value);
    if (key === 'trackOnly') value = yesOrBlank(updates[key]);
    if (key === 'assetId') value = validRecordId(value) || '';
    if (key === 'state') value = cleanState(value);
    if (key === 'taxYear') value = cleanTaxYear(value);
    sets.push(config.fields[key] + ' = ?');
    values.push(dbValue(value));
  }
  if (!sets.length) throw new ApiError('No editable fields were supplied.');
  sets.push('updated_at = ?', 'updated_source = ?');
  values.push(nowStamp(env), clean(payload.source || 'Logbook controls'));

  const sql = 'UPDATE ' + config.table + ' SET ' + sets.join(', ') + ' WHERE user_id = ? AND ' + config.idCol + ' = ?';
  const res = await env.DB.prepare(sql).bind(...values, user.id, id).run();
  if (!res.meta || !res.meta.changes) throw new ApiError('Record not found.', 404);
  if (type === 'work' && ['startTime', 'endTime', 'hours'].some((k) => Object.prototype.hasOwnProperty.call(updates, k))) {
    await syncWorkTimesAfterEdit(env, user, id, updates);
  } else if (type === 'work' && Object.prototype.hasOwnProperty.call(updates, 'billableDays')) {
    const row = await env.DB.prepare('SELECT pay_type, billable_days, rate, hours FROM work_log WHERE user_id = ? AND entry_id = ?').bind(user.id, id).first();
    if (row) {
      const pay = calculateEstimatedPay(row.pay_type, row.billable_days === null ? '' : row.billable_days, row.rate === null ? '' : row.rate, row.hours === null ? '' : row.hours);
      await env.DB.prepare('UPDATE work_log SET estimated_pay = ? WHERE user_id = ? AND entry_id = ?').bind(dbValue(pay), user.id, id).run();
    }
  }
  await audit(env, user.id, 'UPDATE_LOGBOOK_ENTRY', type + ':' + id);
  return { ok: true, id, type, message: 'Logbook entry updated.' };
}

async function softDeleteLogbookEntry(env, user, payload) {
  payload = payload || {};
  const { type, id, config } = logbookConfig(payload.type, payload.id);
  const stamp = nowStamp(env);
  const res = await env.DB.prepare('UPDATE ' + config.table + " SET deleted = 'Yes', deleted_at = ?, delete_reason = ?, updated_at = ?, updated_source = ? WHERE user_id = ? AND " + config.idCol + ' = ?')
    .bind(stamp, clean(payload.reason || 'Deleted from Logbook'), stamp, clean(payload.source || 'Logbook controls'), user.id, id).run();
  if (!res.meta || !res.meta.changes) throw new ApiError('Record not found.', 404);
  await audit(env, user.id, 'SOFT_DELETE_LOGBOOK_ENTRY', type + ':' + id);
  return { ok: true, id, type, message: 'Logbook entry hidden and recoverable.' };
}

async function restoreLogbookEntry(env, user, payload) {
  payload = payload || {};
  const { type, id, config } = logbookConfig(payload.type, payload.id);
  const res = await env.DB.prepare('UPDATE ' + config.table + " SET deleted = '', deleted_at = '', delete_reason = '', updated_at = ?, updated_source = ? WHERE user_id = ? AND " + config.idCol + ' = ?')
    .bind(nowStamp(env), clean(payload.source || 'Logbook restore'), user.id, id).run();
  if (!res.meta || !res.meta.changes) throw new ApiError('Record not found.', 404);
  await audit(env, user.id, 'RESTORE_LOGBOOK_ENTRY', type + ':' + id);
  return { ok: true, id, type, message: 'Logbook entry restored.' };
}

/* ------------------------------------------------------------------ */
/* Reads: weekly review, logbook, report, settings                     */
/* ------------------------------------------------------------------ */

const NOT_DELETED = " AND UPPER(COALESCE(deleted, '')) NOT IN ('YES', 'TRUE', '1')";

async function allRows(env, user, table, extra) {
  const res = await env.DB.prepare('SELECT * FROM ' + table + ' WHERE user_id = ?' + NOT_DELETED + (extra || '')).bind(user.id).all();
  return res.results || [];
}

// Read-only: everything dated inside [start, end] (YYYY-MM-DD) for the Calendar.
// A work log counts on every day it spans (hitch start..end, or its time blocks).
async function getCalendarRange(env, user, payload) {
  const isDay = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ''));
  let start = clean(payload.start);
  let end = clean(payload.end);
  if (!isDay(start) || !isDay(end)) {
    const t = dateKey(new Date(), env);
    start = t.slice(0, 8) + '01';
    end = t.slice(0, 8) + '31';
  }
  if (end < start) { const x = start; start = end; end = x; }
  const inRange = (d) => d && d >= start && d <= end;
  const work = (await allRows(env, user, 'work_log')).map((r) => {
    const item = mapWork(r);
    const days = [dateKey(r.work_start_date, env), dateKey(r.work_end_date, env), dateKey(r.work_date || r.timestamp, env)];
    (item.timeBlocks || []).forEach((b) => { days.push(dateKey(b.start, env)); days.push(dateKey(b.end, env)); });
    const valid = days.filter(Boolean).sort();
    item.spanStart = valid[0] || '';
    item.spanEnd = valid[valid.length - 1] || '';
    return item;
  }).filter((w) => w.spanStart && w.spanStart <= end && w.spanEnd >= start);
  const receipts = (await allRows(env, user, 'receipts')).filter((r) => inRange(dateKey(r.receipt_date || r.timestamp, env))).map(mapReceipt);
  const mileage = (await allRows(env, user, 'mileage')).filter((r) => inRange(dateKey(r.trip_date || r.timestamp, env))).map(mapMileage);
  const notes = (await allRows(env, user, 'notes')).filter((r) => inRange(dateKey(r.note_date || r.timestamp, env))).map(mapNote);
  return { start, end, work, receipts, mileage, notes };
}

async function getWeeklyReview(env, user) {
  const work = await allRows(env, user, 'work_log');
  const receipts = await allRows(env, user, 'receipts');
  const mileage = await allRows(env, user, 'mileage');

  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const recentWork = work.filter((r) => dateInRange(r.work_date || r.timestamp, sevenDaysAgo));
  const recentReceipts = receipts.filter((r) => dateInRange(r.receipt_date || r.timestamp, sevenDaysAgo));
  const recentMileage = mileage.filter((r) => dateInRange(r.trip_date || r.timestamp, sevenDaysAgo));

  const missingEndTime = recentWork.filter((r) => !r.end_time).length;
  const missingWorkNotes = recentWork.filter((r) => !r.work_performed && !r.notes).length;
  const missingReceiptFile = recentReceipts.filter((r) => !r.file_url).length;
  const missingReceiptAmount = recentReceipts.filter((r) => !r.amount).length;
  const missingMileage = recentMileage.filter((r) => !r.miles && clean(r.status).toUpperCase() !== 'OPEN').length;
  const openMileageSessions = mileage.filter((r) => clean(r.status).toUpperCase() === 'OPEN').length;

  return {
    workLogs: recentWork.length,
    receipts: recentReceipts.length,
    mileageLogs: recentMileage.length,
    missingEndTime, missingWorkNotes, missingReceiptFile, missingReceiptAmount, missingMileage, openMileageSessions,
    openItems: missingEndTime + missingReceiptFile + missingReceiptAmount + missingMileage + openMileageSessions
  };
}

async function getLogbook(env, user, limit) {
  limit = Math.max(1, Math.min(50, Number(limit) || 25));
  const recent = async (table, mapper) => (await allRows(env, user, table, ' ORDER BY rowid DESC LIMIT ' + limit)).map(mapper);
  return {
    work: await recent('work_log', mapWork),
    mileage: await recent('mileage', mapMileage),
    receipts: await recent('receipts', mapReceipt),
    notes: await recent('notes', mapNote),
    income: await recent('income', mapIncome),
    taxPayments: await recent('tax_payments', mapTaxPayment)
  };
}

async function getReportData(env, user, payload) {
  payload = payload || {};
  const startDate = clean(payload.startDate);
  const endDate = clean(payload.endDate);
  const inRange = (value) => {
    const key = dateKey(value, env);
    if (!key) return false;
    if (startDate && key < startDate) return false;
    if (endDate && key > endDate) return false;
    return true;
  };

  const work = (await allRows(env, user, 'work_log')).filter((r) => inRange(r.work_date || r.timestamp)).map(mapWork);
  const receipts = (await allRows(env, user, 'receipts')).filter((r) => inRange(r.receipt_date || r.timestamp)).map(mapReceipt);
  const mileage = (await allRows(env, user, 'mileage')).filter((r) => inRange(r.trip_date || r.timestamp)).map(mapMileage);
  const taxNotes = (await allRows(env, user, 'tax_notes')).filter((r) => inRange(r.event_date || r.timestamp)).map(mapTaxNote);
  const taxPayments = (await allRows(env, user, 'tax_payments')).filter((r) => inRange(r.paid_date || r.timestamp)).map(mapTaxPayment);

  // Tracking-only receipts stay in `receipts` (expense report) but out of every CPA number and flag.
  const taxReceipts = receipts.filter((r) => !r.trackOnly);
  const trackingReceipts = receipts.filter((r) => r.trackOnly);

  return {
    generatedAt: nowStamp(env),
    range: { startDate, endDate },
    summary: buildReportSummary(work, taxReceipts, mileage),
    expenseByCategory: buildExpenseByCategory(taxReceipts),
    trackingOnly: { count: trackingReceipts.length, total: round2(trackingReceipts.reduce((sum, r) => sum + reportNumber(r.amount), 0)) },
    reimbursements: buildReimbursementSummary(taxReceipts),
    reviewFlags: (await buildDuplicateFlags(env, user, inRange)).concat(buildReportReviewFlags(work, taxReceipts, mileage)),
    missingInfo: buildReportMissingInfo(work, taxReceipts, mileage),
    work: sortReportRows(work),
    receipts: sortReportRows(receipts),
    mileage: sortReportRows(mileage),
    taxNotes: sortReportRows(taxNotes),
    taxPayments: sortReportRows(taxPayments)
  };
}

/* ------------------------------------------------------------------ */
/* Possible duplicates (api-v1.14.0)                                   */
/* ------------------------------------------------------------------ */

// Only ever a warning: nothing is blocked, merged or deleted. `day` groups records that can match by date.
const DUPLICATE_TYPES = {
  receipt: { table: 'receipts', map: mapReceipt, bucket: 'Receipt', same: (a, b) => a.amount !== '' && a.amount === b.amount && sameName(a.name, b.name, true) },
  income: { table: 'income', map: mapIncome, bucket: 'Income', same: (a, b) => a.amount !== '' && a.amount === b.amount && sameName(a.name, b.name, false) },
  taxPayment: { table: 'tax_payments', map: mapTaxPayment, bucket: 'Tax payment', same: (a, b) => a.amount !== '' && a.amount === b.amount && a.name === b.name },
  mileage: { table: 'mileage', map: mapMileage, bucket: 'Mileage', same: sameTrip },
  workLog: { table: 'work_log', map: mapWork, bucket: 'Work', same: sameWork }
};

function nameKey(value) {
  return clean(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// "Shell" matches "SHELL #4021". With blankOk, a missing name matches anything.
function sameName(a, b, blankOk) {
  if (a === b) return true;
  if (!a || !b) return blankOk;
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  return short.length >= 3 && long.startsWith(short);
}

function sameTrip(a, b) {
  if (a.start !== '' && a.end !== '' && a.start === b.start && a.end === b.end) return true;
  return !!a.from && !!a.to && a.miles !== '' && a.from === b.from && a.to === b.to && a.miles === b.miles;
}

function sameWork(a, b) {
  if (!(a.site || a.name) || a.site !== b.site || !sameName(a.name, b.name, true)) return false;
  // Two clocked shifts on one day are fine unless the times overlap. A day rate bills the whole day.
  if (!a.dayRate && !b.dayRate && a.blocks.length && b.blocks.length) {
    return a.blocks.some((x) => b.blocks.some((y) => x[0] < y[1] && y[0] < x[1]));
  }
  return a.day <= b.lastDay && b.day <= a.lastDay;
}

// Comparable values for one record, from the same mapped shape the Logbook and reports use.
function duplicateKey(type, r, env) {
  const cents = (x) => { const n = toNumber(x); return n === '' ? '' : Math.round(n * 100); };
  const key = { id: r.id, record: r, day: dateKey(r.date, env), amount: cents(r.amount), name: nameKey(r.vendor || r.payer) };
  if (type === 'taxPayment') key.name = nameKey(r.agency) + '|' + nameKey(r.state);
  if (type === 'mileage') {
    Object.assign(key, { start: cents(r.startOdometer), end: cents(r.endOdometer), miles: cents(r.miles), from: nameKey(r.from), to: nameKey(r.to) });
  }
  if (type === 'workLog') {
    const day = dateKey(r.workStartDate, env) || key.day;
    const lastDay = dateKey(r.workEndDate, env) || day;
    Object.assign(key, {
      name: nameKey(r.client), site: nameKey(r.site), day: day, lastDay: lastDay < day ? day : lastDay,
      dayRate: clean(r.payType).toLowerCase().indexOf('day') !== -1,
      blocks: (r.timeBlocks || []).map((b) => [Date.parse(b.start), Date.parse(b.end)]).filter((b) => b[1] > b[0])
    });
  }
  return key;
}

async function duplicateKeys(env, user, type) {
  const rule = DUPLICATE_TYPES[type];
  return (await allRows(env, user, rule.table, ' ORDER BY rowid')).map((r) => duplicateKey(type, rule.map(r), env)).filter((k) => k.day);
}

// What the app shows for a match: "Shell, $62.10, Dec 20, 2026".
function duplicateLabel(type, key) {
  const r = key.record;
  const day = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const parts = [clean(r.title)];
  if (r.amount) parts.push('$' + Number(r.amount).toFixed(2));
  if (type === 'mileage' && r.miles) parts.push(r.miles + ' miles');
  parts.push(day(key.day) + (key.lastDay && key.lastDay !== key.day ? ' to ' + day(key.lastDay) : ''));
  return parts.filter(Boolean).join(', ');
}

// Read-only: saved records that look like the one about to be saved (app field names, as in `save`).
async function findDuplicates(env, user, type, record) {
  if (!Object.prototype.hasOwnProperty.call(DUPLICATE_TYPES, type)) return [];
  const p = record || {};
  const mapped = Object.assign({}, p, {
    id: validRecordId(p.receiptId || p.incomeId || p.paymentId || p.mileageId || p.entryId),
    date: p.receiptDate || p.paidDate || p.tripDate || p.workDate,
    miles: clean(p.miles) !== '' ? p.miles : calculateMiles(toNumber(p.startOdometer), toNumber(p.endOdometer)),
    timeBlocks: p.startTime ? [{ start: p.startTime, end: p.endTime }] : []
  });
  const mine = duplicateKey(type, mapped, env);
  if (!mine.day) return [];
  const rule = DUPLICATE_TYPES[type];
  return (await duplicateKeys(env, user, type))
    .filter((k) => k.id !== mine.id && (type === 'workLog' || k.day === mine.day) && rule.same(mine, k))
    .map((k) => ({ id: k.id, label: duplicateLabel(type, k) }));
}

// One flag per extra copy dated in the report range. The first copy is not flagged, unless its match is outside the range.
async function buildDuplicateFlags(env, user, inRange) {
  const flags = [];
  for (const type of Object.keys(DUPLICATE_TYPES)) {
    const rule = DUPLICATE_TYPES[type];
    const seen = new Map();
    // Tracking-only receipts are not counted, so they can't double an expense.
    const keys = (await duplicateKeys(env, user, type)).filter((k) => !k.record.trackOnly);
    keys.forEach((k) => {
      const group = type === 'workLog' ? 'all' : k.day;
      const earlier = seen.get(group) || [];
      const match = earlier.find((e) => rule.same(k, e));
      if (match) {
        const flagged = inRange(k.record.date || k.day) ? k : (inRange(match.record.date || match.day) ? match : null);
        const other = flagged === k ? match : k;
        if (flagged) addFlag(flags, flagged.record, rule.bucket, 'Possible duplicate of: ' + duplicateLabel(type, other));
      }
      earlier.push(k);
      seen.set(group, earlier);
    });
  }
  return flags;
}

function sortReportRows(rows) {
  return (rows || []).sort((a, b) => String(a.date || a.timestamp || '').localeCompare(String(b.date || b.timestamp || '')));
}

function buildReportSummary(work, receipts, mileage) {
  // Day-rate jobs bill in days, everything else in hours; never mix the two.
  const t = work.reduce((acc, r) => {
    const dayRate = String(r.payType || '').toLowerCase().indexOf('day') !== -1;
    acc.hours += reportNumber(r.hours);
    if (dayRate) acc.billableDays += reportNumber(r.billableDays);
    else acc.hourlyHours += reportNumber(r.hours);
    acc.estimatedPay += reportNumber(r.estimatedPay);
    return acc;
  }, { hours: 0, hourlyHours: 0, billableDays: 0, estimatedPay: 0 });
  const expenseTotal = receipts.reduce((sum, r) => sum + reportNumber(r.amount), 0);
  const miles = mileage.reduce((sum, r) => sum + reportNumber(r.miles), 0);
  return {
    workCount: work.length, receiptCount: receipts.length, mileageCount: mileage.length,
    hours: round2(t.hours), hourlyHours: round2(t.hourlyHours), billableDays: round2(t.billableDays), estimatedPay: round2(t.estimatedPay),
    expenseTotal: round2(expenseTotal), businessMiles: round2(miles)
  };
}

function buildExpenseByCategory(receipts) {
  const totals = {};
  receipts.forEach((r) => {
    const category = clean(r.category || 'Other') || 'Other';
    totals[category] = (totals[category] || 0) + reportNumber(r.amount);
  });
  return Object.keys(totals).sort().map((category) => ({ category, total: round2(totals[category]) }));
}

function buildReimbursementSummary(receipts) {
  const s = { Yes: 0, No: 0, Unknown: 0 };
  receipts.forEach((r) => {
    const key = Object.prototype.hasOwnProperty.call(s, r.reimbursable) ? r.reimbursable : 'Unknown';
    s[key] += reportNumber(r.amount);
  });
  return { yes: round2(s.Yes), no: round2(s.No), unknown: round2(s.Unknown) };
}

function buildReportReviewFlags(work, receipts, mileage) {
  const flags = [];
  receipts.forEach((r) => {
    const category = clean(r.category);
    const hay = [r.vendor, r.category, r.notes, r.aiStatus].join(' ').toLowerCase();
    if (category === 'Other') addFlag(flags, r, 'Receipt', 'Category is Other.');
    if (category === 'Meals') addFlag(flags, r, 'Receipt', 'Meals may need CPA review.');
    if (clean(r.reimbursable) === 'Unknown') addFlag(flags, r, 'Receipt', 'Reimbursement status is Unknown.');
    if (hay.indexOf('mixed') !== -1 || hay.indexOf('personal') !== -1 || hay.indexOf('split') !== -1) addFlag(flags, r, 'Receipt', 'Possible mixed business/personal expense.');
    if (['fuel', 'vehicle', 'tire', 'maintenance', 'repair'].some((w) => hay.indexOf(w) !== -1)) addFlag(flags, r, 'Vehicle', 'Vehicle-related expense.');
    if (['tool', 'equipment', 'computer'].some((w) => hay.indexOf(w) !== -1)) addFlag(flags, r, 'Receipt', 'Tool/equipment purchase may need classification.');
    if (clean(r.aiStatus).toLowerCase().indexOf('needs cpa review') !== -1) addFlag(flags, r, 'Receipt', r.aiStatus);
  });
  mileage.forEach((r) => {
    if (!r.purpose) addFlag(flags, r, 'Mileage', 'Missing trip purpose.');
    if (!r.miles) addFlag(flags, r, 'Mileage', 'Missing calculated miles.');
  });
  work.forEach((r) => {
    if (!r.endTime) addFlag(flags, r, 'Work', 'Missing end time.');
    if (!r.workPerformed && !r.notes) addFlag(flags, r, 'Work', 'Missing work description/notes.');
  });
  return flags;
}

function buildReportMissingInfo(work, receipts, mileage) {
  const missing = [];
  receipts.forEach((r) => {
    if (!r.date) addMissing(missing, r, 'Receipt date');
    if (!r.vendor) addMissing(missing, r, 'Receipt vendor');
    if (!r.amount) addMissing(missing, r, 'Receipt amount');
    if (!r.fileUrl) addMissing(missing, r, 'Receipt proof file');
    if (r.reimbursable === 'Unknown') addMissing(missing, r, 'Reimbursement status');
  });
  mileage.forEach((r) => {
    if (!r.date) addMissing(missing, r, 'Mileage date');
    if (!r.miles) addMissing(missing, r, 'Mileage miles');
    if (!r.purpose) addMissing(missing, r, 'Mileage purpose');
  });
  work.forEach((r) => {
    if (!r.endTime) addMissing(missing, r, 'Work end time');
    if (!r.workPerformed && !r.notes) addMissing(missing, r, 'Work performed/notes');
  });
  return missing;
}

function addFlag(flags, row, bucket, reason) {
  flags.push({ bucket, id: row.id || '', date: row.date || row.timestamp || '', title: row.title || row.vendor || row.site || '', reason: clean(reason) });
}

function addMissing(missing, row, field) {
  missing.push({ id: row.id || '', date: row.date || row.timestamp || '', title: row.title || row.vendor || row.site || '', field });
}

async function getTaxSummary(env, user) {
  const s = await getSettings(env, user);
  return {
    reservePercent: s.taxReservePercent || '25',
    reminderEnabled: s.quarterlyReminderEnabled || 'TRUE',
    nextReviewDate: s.nextTaxReviewDate || '',
    note: 'Reminder only. Confirm real tax requirements with CPA/tax preparer.'
  };
}

async function seedSettings(env, userId) {
  const stmts = DEFAULT_SETTINGS.map((row) =>
    env.DB.prepare('INSERT OR IGNORE INTO settings (user_id, key, value, notes) VALUES (?, ?, ?, ?)').bind(userId, row[0], row[1], row[2]));
  await env.DB.batch(stmts);
}

async function getSettings(env, user) {
  const res = await env.DB.prepare('SELECT key, value FROM settings WHERE user_id = ?').bind(user.id).all();
  const settings = {};
  (res.results || []).forEach((r) => { if (r.key) settings[r.key] = r.value == null ? '' : r.value; });
  return settings;
}

// api-v1.7.1: the clients table is never filled in, so the Client list also offers every client name
// already used on the user's work logs, mileage, receipts and notes (deleted records left out).
// Saved clients come first in the merge so their details win; names match ignoring case and spaces.
async function getClients(env, user) {
  const res = await env.DB.prepare('SELECT name, default_site, contact, notes FROM clients WHERE user_id = ? AND active = 1 ORDER BY name').bind(user.id).all();
  const saved = (res.results || []).filter((r) => clean(r.name)).map((r) => ({ name: clean(r.name), defaultSite: r.default_site || '', contact: r.contact || '', notes: r.notes || '' }));
  const used = await env.DB.prepare(
    'SELECT client FROM work_log WHERE user_id = ?1' + NOT_DELETED +
    ' UNION SELECT client FROM mileage WHERE user_id = ?1' + NOT_DELETED +
    ' UNION SELECT client FROM receipts WHERE user_id = ?1' + NOT_DELETED +
    ' UNION SELECT client FROM notes WHERE user_id = ?1' + NOT_DELETED
  ).bind(user.id).all();
  const byKey = new Map();
  saved.forEach((c) => { const k = c.name.toLowerCase(); if (!byKey.has(k)) byKey.set(k, c); });
  (used.results || []).forEach((r) => {
    const name = clean(r.client).replace(/\s+/g, ' ');
    const k = name.toLowerCase();
    if (name && !byKey.has(k)) byKey.set(k, { name, defaultSite: '', contact: '', notes: '' });
  });
  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/* Row -> API shape (identical field names to Code.gs) */

function mapWork(r) {
  return {
    type: 'work', id: v(r.entry_id), timestamp: v(r.timestamp), title: v(r.site || r.client || 'Work Log'),
    client: v(r.client), site: v(r.site), date: v(r.work_date), startTime: v(r.start_time), endTime: v(r.end_time),
    hours: v(r.hours), status: v(r.status), workPerformed: v(r.work_performed), notes: v(r.notes),
    miles: v(r.miles), billableDays: v(r.billable_days), rate: v(r.rate), estimatedPay: v(r.estimated_pay),
    payType: v(r.pay_type), timeBlocks: workBlocks(r),
    workSpan: v(r.work_span), workStartDate: v(r.work_start_date), workEndDate: v(r.work_end_date)
  };
}

function mapMileage(r) {
  return {
    type: 'mileage', id: v(r.mileage_id), timestamp: v(r.timestamp),
    title: v((r.from_place && r.to_place) ? r.from_place + ' → ' + r.to_place : (r.site || 'Mileage')),
    client: v(r.client), site: v(r.site), date: v(r.trip_date),
    startOdometer: v(r.start_odometer), endOdometer: v(r.end_odometer), miles: v(r.miles),
    from: v(r.from_place), to: v(r.to_place), purpose: v(r.purpose), reimbursed: v(r.reimbursed), notes: v(r.notes),
    status: v(r.status) || 'Complete'
  };
}

function mapReceipt(r) {
  return {
    type: 'receipt', id: v(r.receipt_id), timestamp: v(r.timestamp), title: v(r.vendor || r.category || 'Receipt'),
    client: v(r.client), site: v(r.site), date: v(r.receipt_date), vendor: v(r.vendor), amount: v(r.amount),
    category: v(r.category), reimbursable: v(r.reimbursable), notes: v(r.notes),
    invoiceNumber: v(r.invoice_number), subtotal: v(r.subtotal), salesTax: v(r.sales_tax),
    paymentMethod: v(r.payment_method), cardLast4: v(r.card_last4), fileUrl: v(r.file_url), aiStatus: v(r.ai_status),
    trackOnly: yesOrBlank(r.track_only), assetId: v(r.asset_id)
  };
}

function mapNote(r) {
  return {
    type: 'note', id: v(r.note_id), timestamp: v(r.timestamp), title: v(r.type || 'Note / Photo'),
    client: v(r.client), site: v(r.site), date: v(r.note_date), noteType: v(r.type), note: v(r.note),
    status: v(r.status), fileUrl: v(r.file_url)
  };
}

function mapTaxNote(r) {
  return {
    type: 'tax', id: v(r.tax_event_id), timestamp: v(r.timestamp), title: v(r.type || 'Tax Note'),
    date: v(r.event_date), taxType: v(r.type), amount: v(r.amount), notes: v(r.notes), status: v(r.status)
  };
}

function mapIncome(r) {
  return {
    type: 'income', id: v(r.income_id), timestamp: v(r.timestamp), title: v(r.payer || 'Income'),
    date: v(r.paid_date), payer: v(r.payer), amount: v(r.amount), method: v(r.method),
    form1099: v(r.form_1099), workEntryId: v(r.work_entry_id), notes: v(r.notes)
  };
}

function mapTaxPayment(r) {
  const who = r.agency === 'State' ? 'State' + (r.state ? ' (' + r.state + ')' : '') : v(r.agency || 'Tax');
  return {
    type: 'taxpay', id: v(r.payment_id), timestamp: v(r.timestamp),
    title: who + ' tax payment', date: v(r.paid_date), amount: v(r.amount), agency: v(r.agency),
    state: v(r.state), taxYear: v(r.tax_year), period: v(r.period), notes: v(r.notes)
  };
}

/* ------------------------------------------------------------------ */
/* Active Work Session / open trip (server copy)                       */
/* ------------------------------------------------------------------ */

const SESSION_KINDS = ['work', 'mileage'];

async function getActiveSessions(env, user) {
  const res = await env.DB.prepare('SELECT kind, data, updated_at FROM active_sessions WHERE user_id = ?').bind(user.id).all();
  const out = {};
  (res.results || []).forEach((r) => { out[r.kind] = parseJsonSafe(r.data, null); });
  return out;
}

async function setActiveSession(env, user, payload) {
  const kind = clean(payload.kind);
  if (SESSION_KINDS.indexOf(kind) === -1) throw new ApiError('Unknown session kind.');
  const data = JSON.stringify(payload.data || {});
  if (data.length > 20000) throw new ApiError('Session data is too large.');
  await env.DB.prepare('INSERT INTO active_sessions (user_id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .bind(user.id, kind, data, nowStamp(env)).run();
  await audit(env, user.id, 'SET_ACTIVE_SESSION', kind);
  return { ok: true, kind };
}

async function clearActiveSession(env, user, payload) {
  const kind = clean(payload.kind);
  if (SESSION_KINDS.indexOf(kind) === -1) throw new ApiError('Unknown session kind.');
  await env.DB.prepare('DELETE FROM active_sessions WHERE user_id = ? AND kind = ?').bind(user.id, kind).run();
  await audit(env, user.id, 'CLEAR_ACTIVE_SESSION', kind);
  return { ok: true, kind };
}

/* ------------------------------------------------------------------ */
/* Receipt AI (Gemini). The key is a Worker secret, never in the page. */
/* ------------------------------------------------------------------ */

async function analyzeReceiptDraft(env, ctx, user, payload) {
  payload = payload || {};
  const requestId = validateRequestId(payload.requestId);
  await putDraft(env, user, requestId, { state: 'pending' });
  try {
    const draft = await callGeminiReceiptDraft(env, normalizeReceiptAiFiles(payload));
    await putDraft(env, user, requestId, { state: 'complete', draft });
    return { ok: true, requestId, state: 'complete', draft };
  } catch (err) {
    const message = safeReceiptAiError(err);
    await putDraft(env, user, requestId, { state: 'error', message });
    return { ok: true, requestId, state: 'error', message };
  }
}

async function getReceiptDraft(env, user, payload) {
  const requestId = validateRequestId(payload.requestId);
  const cutoff = new Date(Date.now() - RECEIPT_AI.draftMinutes * 60000).toISOString();
  const row = await env.DB.prepare('SELECT data FROM receipt_drafts WHERE user_id = ? AND request_id = ? AND created_at >= ?').bind(user.id, requestId, cutoff).first();
  if (!row) return { ok: true, state: 'pending' };
  const result = parseJsonSafe(row.data, { state: 'pending' });
  result.ok = true;
  return result;
}

async function putDraft(env, user, requestId, data) {
  const cutoff = new Date(Date.now() - RECEIPT_AI.draftMinutes * 60000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM receipt_drafts WHERE created_at < ?').bind(cutoff),
    env.DB.prepare('INSERT INTO receipt_drafts (user_id, request_id, state, data, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, request_id) DO UPDATE SET state = excluded.state, data = excluded.data')
      .bind(user.id, requestId, data.state, JSON.stringify(data), new Date().toISOString())
  ]);
}

async function callGeminiReceiptDraft(env, filePayloads) {
  const apiKey = clean(env.GEMINI_API_KEY);
  if (!apiKey) throw new Error('CONFIG_MISSING');
  let model = clean(env.GEMINI_RECEIPT_MODEL) || RECEIPT_AI.defaultModel;
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) model = RECEIPT_AI.defaultModel;

  const prepared = validateReceiptAiFiles(filePayloads);
  const prompt = [
    'Read the attached receipt or invoice image(s) or PDF(s) and return one JSON object only.',
    'The images may be multiple proofs for one purchase, such as a detailed invoice plus a credit-card receipt.',
    'Treat them as one transaction. Do not double-count totals. Prefer detailed invoice lines for purchase notes and the payment slip for payment/card proof.',
    'Do not use markdown, code fences, commentary, or extra text.',
    'Use exactly these keys: vendor, receiptDate, invoiceNumber, subtotal, salesTax, totalAmount, paymentMethod, cardLast4, category, client, site, notes, reimbursable, confidence, needsCpaReview, cpaReviewReason, missingFields.',
    'vendor: visible vendor, shop, restaurant, or service-provider name, otherwise empty string.',
    'receiptDate: YYYY-MM-DD when visible, otherwise empty string.',
    'invoiceNumber: only an explicitly labeled receipt or invoice number. Do not use authorization, approval, terminal, merchant, or unrelated reference codes.',
    'subtotal: printed subtotal as a number. Do not calculate or infer it when it is not shown.',
    'salesTax: printed sales tax as a number. Do not calculate or infer it when it is not shown.',
    'totalAmount: final charged total as a number, otherwise 0.',
    'paymentMethod: exactly Unknown, Card, Cash, Check, Bank / ACH, or Other. Normalize credit card, debit card, Visa, Mastercard, Amex, and Discover to Card.',
    'cardLast4: exactly four digits only when the last four card digits are visible, otherwise empty string. Never return a full card number.',
    'category: exactly one of Materials, Fuel, Tools, Meals, Parking/Tolls, Supplies, Repair/Service, Other. Use Repair/Service for maintenance, repairs, oil changes, tires and parts for a vehicle, machine or property.',
    'client and site: empty strings unless clearly printed and identifiable on the receipt.',
    'notes: concise readable purchase summary, maximum 240 characters, with no claim that anything is deductible.',
    'reimbursable: exactly Unknown, Yes, or No. Use Unknown unless the receipt clearly supports another value.',
    'confidence: integer from 0 to 100.',
    'needsCpaReview: boolean.',
    'cpaReviewReason: short reason or empty string.',
    'missingFields: array containing only vendor, receiptDate, invoiceNumber, totalAmount, subtotal, salesTax, paymentMethod, cardLast4, category, client, site, notes, reimbursable.',
    'Do not mark invoiceNumber, subtotal, salesTax, or cardLast4 missing merely because the document does not print them.',
    'Set needsCpaReview true for low confidence, missing essential fields, uncertain category, meals or entertainment, possible mixed personal/business items, fuel or vehicle ambiguity, or equipment that may need capitalization.',
    'Do not include full payment-card numbers or unrelated personal information.',
    'Example shape: {"vendor":"","receiptDate":"","invoiceNumber":"","subtotal":0,"salesTax":0,"totalAmount":0,"paymentMethod":"Unknown","cardLast4":"","category":"Other","client":"","site":"","notes":"","reimbursable":"Unknown","confidence":0,"needsCpaReview":true,"cpaReviewReason":"","missingFields":[]}'
  ].join(' ');

  return sanitizeReceiptAiDraft(await callGeminiJson(env, model, prepared, prompt));
}

// Sends files + a prompt to Gemini and returns the parsed JSON object it answers with.
// Same model chain and time limits as receipt AI. Nothing is stored here.
async function callGeminiJson(env, model, prepared, prompt) {
  const apiKey = clean(env.GEMINI_API_KEY);
  if (!apiKey) throw new Error('CONFIG_MISSING');
  const parts = prepared.map((p) => ({ inlineData: { mimeType: p.mimeType, data: p.base64 } }));
  parts.push({ text: prompt });

  const requestBody = JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.1, maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'low' } } });
  // Slow or 5xx: try the newer model next, then the configured one again.
  const attempts = [model].concat(RECEIPT_AI.fallbackModels.filter((m) => m !== model));
  const trace = [];
  // Whole AI read must finish inside ~75s so the page (90s) always gets an answer.
  const started = Date.now();
  let res, text;
  for (let i = 0; i < attempts.length; i++) {
    model = attempts[i];
    if (i > 0) await new Promise((r) => setTimeout(r, 1500));
    const left = 75000 - (Date.now() - started);
    if (left < 10000) break;
    const t0 = Date.now();
    const short = model.replace(/^gemini-/, '');
    try {
      res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: requestBody,
        signal: AbortSignal.timeout(Math.min(25000, left))
      });
      text = await res.text();
    } catch (err) {
      const name = (err && err.name) || 'Error';
      trace.push(short + ' ' + (name === 'TimeoutError' || name === 'AbortError' ? 'no answer' : name) + ' ' + Math.round((Date.now() - t0) / 1000) + 's');
      logAiFailure('FETCH_FAIL attempt=' + (i + 1), model, name + ': ' + String((err && err.message) || err));
      res = null;
      continue;
    }
    trace.push(short + ' HTTP ' + res.status + ' ' + Math.round((Date.now() - t0) / 1000) + 's');
    if (res.status >= 200 && res.status < 300) break;
    logAiFailure('HTTP_' + res.status + ' attempt=' + (i + 1), model, text);
    // 401/403/429 mean the key or quota: another model won't help. Anything else: try the next one.
    if (res.status === 401 || res.status === 403 || res.status === 429) break;
  }
  if (!res) throw new Error('GEMINI_TIMEOUT [' + trace.join(', ') + ']');
  if (res.status < 200 || res.status >= 300) {
    throw new Error('GEMINI_HTTP_' + res.status + ' [' + trace.join(', ') + ']');
  }
  const body = parseJsonSafe(text, null);
  if (!body) { logAiFailure('BAD_RESPONSE', model, text); throw new Error('GEMINI_BAD_RESPONSE'); }
  if (body.promptFeedback && body.promptFeedback.blockReason) { logAiFailure('BLOCKED', model, JSON.stringify(body.promptFeedback)); throw new Error('GEMINI_BLOCKED'); }

  const responseParts = body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts;
  const modelText = Array.isArray(responseParts)
    ? responseParts.filter((p) => p && p.thought !== true && typeof p.text === 'string').map((p) => p.text).join('\n').trim()
    : '';
  const rawDraft = parseJsonSafe(extractJsonText(modelText), null);
  if (!rawDraft || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) {
    logAiFailure('BAD_JSON', model, modelText);
    throw new Error('GEMINI_BAD_JSON');
  }
  return rawDraft;
}

// api-v1.8.1: read a W-2 or W-4 to fill the Tax profile. The file is sent to Gemini and then dropped:
// it is never saved to R2 or D1, and only these few fields come back. SSN, EIN, names and addresses are never returned.
async function readTaxForm(env, user, payload) {
  payload = payload || {};
  let model = clean(env.GEMINI_RECEIPT_MODEL) || RECEIPT_AI.defaultModel;
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) model = RECEIPT_AI.defaultModel;
  try {
    const prepared = validateReceiptAiFiles(normalizeReceiptAiFiles(payload).slice(0, 2));
    const prompt = [
      'The attached image(s) or PDF show a US tax form: either a Form W-2 (Wage and Tax Statement) or a Form W-4 (Employee\'s Withholding Certificate).',
      'Return one JSON object only, no markdown or extra text, with exactly these keys: formType, taxYear, wages, federalWithheld, stateCode, filingStatus, confidence.',
      'formType: exactly "W-2", "W-4", or "Other".',
      'taxYear: 4-digit year printed on the form, otherwise 0.',
      'wages: W-2 box 1 (Wages, tips, other compensation) as a number, otherwise 0. If several W-2s are shown, add their box 1 amounts.',
      'federalWithheld: W-2 box 2 (Federal income tax withheld) as a number, otherwise 0. Add them if several W-2s are shown.',
      'stateCode: 2-letter state from W-2 box 15, or the state in the W-4 address, otherwise empty string.',
      'filingStatus: from W-4 Step 1(c) checkbox, exactly one of "Single", "Married filing jointly", "Head of household", or empty string. On a W-4, "Single or Married filing separately" maps to "Single"; "Married filing jointly or Qualifying surviving spouse" maps to "Married filing jointly". For a W-2 use empty string.',
      'confidence: integer 0 to 100.',
      'Never return a Social Security number, EIN, control number, name, or street address.'
    ].join(' ');
    const raw = await callGeminiJson(env, model, prepared, prompt);
    const formType = pickChoice(raw.formType, ['W-2', 'W-4', 'Other'], 'Other');
    const money = (x) => { const n = roundMoney(x); return n === '' || n === 0 ? '' : n; };
    const result = {
      formType: formType,
      taxYear: cleanTaxYear(raw.taxYear) || '',
      wages: formType === 'W-2' ? money(raw.wages) : '',
      federalWithheld: formType === 'W-2' ? money(raw.federalWithheld) : '',
      stateCode: cleanState(raw.stateCode),
      filingStatus: formType === 'W-4' ? pickChoice(raw.filingStatus, FILING_STATUSES, '') : '',
      confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0)))
    };
    await audit(env, user.id, 'READ_TAX_FORM', formType);
    return { ok: true, form: result };
  } catch (err) {
    const m = String((err && err.message) || err);
    console.log('BT_TAX_FORM_FAILED ' + m.slice(0, 200));
    return { ok: false, message: taxFormErrorText(m) };
  }
}

function readerModel(env) {
  const model = clean(env.GEMINI_RECEIPT_MODEL) || RECEIPT_AI.defaultModel;
  return /^[a-zA-Z0-9._-]+$/.test(model) ? model : RECEIPT_AI.defaultModel;
}

// api-v1.9.0: read a 1099, invoice or pay stub to fill the Income form. Same rules as readTaxForm:
// the file goes to Gemini and is dropped, never saved. No SSN/TIN, account numbers or addresses come back.
async function readIncomeDoc(env, user, payload) {
  payload = payload || {};
  try {
    const prepared = validateReceiptAiFiles(normalizeReceiptAiFiles(payload).slice(0, 2));
    const prompt = [
      'The attached image(s) or PDF show a document about money someone was paid: a Form 1099-NEC, 1099-K or 1099-MISC, an invoice they sent, or a pay stub / pay statement.',
      'Return one JSON object only, no markdown or extra text, with exactly these keys: docType, payer, paidDate, taxYear, amount, method, notes, confidence.',
      'docType: exactly one of "1099-NEC", "1099-K", "1099-MISC", "Invoice", "Pay stub", "Other".',
      'payer: the business or person who paid the money (1099: the PAYER name; invoice: the customer billed, "Bill to"; pay stub: the employer or company). Name only, never an address or ID number. Otherwise empty string.',
      'paidDate: YYYY-MM-DD. Pay stub: the pay date or check date. Invoice: the paid date if shown, otherwise the invoice date. 1099: empty string.',
      'taxYear: 4-digit year printed on a 1099, otherwise 0.',
      'amount: as a number. 1099-NEC: box 1. 1099-K: box 1a gross amount. 1099-MISC: add boxes 1, 2, 3 and 7 if filled. Invoice: the invoice total (amount due/paid). Pay stub: gross pay for this pay period, not year-to-date. Otherwise 0.',
      'method: exactly "Direct deposit", "Check", "Cash", "App (Venmo/Zelle/etc.)", "Other", or empty string when not shown.',
      'notes: short plain summary, max 120 characters, like "1099-NEC 2026 year total", "Invoice #1042", or "Pay period Dec 1-14, net $1,850.00". No account numbers.',
      'confidence: integer 0 to 100.',
      'Never return a Social Security number, TIN, EIN, account or routing number, card number, or street address.'
    ].join(' ');
    const raw = await callGeminiJson(env, readerModel(env), prepared, prompt);
    const docType = pickChoice(raw.docType, INCOME_DOC_TYPES, 'Other');
    const is1099 = docType.indexOf('1099') === 0;
    let paidDate = clean(raw.paidDate);
    if (is1099 || !/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) paidDate = '';
    const amount = roundMoney(raw.amount);
    const result = {
      docType: docType,
      payer: stripIds(cleanAiText(raw.payer, 120)),
      paidDate: paidDate,
      taxYear: is1099 ? (cleanTaxYear(raw.taxYear) || '') : '',
      amount: amount === '' || !(amount > 0) ? '' : amount,
      method: pickChoice(raw.method, INCOME_METHODS, ''),
      form1099: is1099 ? 'Yes' : '',
      notes: stripIds(cleanAiText(raw.notes, 120)),
      confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0)))
    };
    await audit(env, user.id, 'READ_INCOME_DOC', docType);
    return { ok: true, doc: result };
  } catch (err) {
    const m = String((err && err.message) || err);
    console.log('BT_INCOME_DOC_FAILED ' + m.slice(0, 200));
    return { ok: false, message: readerErrorText(m, 'document') };
  }
}

// api-v1.9.0: read the odometer number from one dashboard photo. Photo is never saved.
async function readOdometer(env, user, payload) {
  payload = payload || {};
  try {
    const prepared = validateReceiptAiFiles(normalizeReceiptAiFiles(payload).slice(0, 1));
    const prompt = [
      'The attached photo shows a vehicle dashboard or instrument cluster.',
      'Return one JSON object only, no markdown or extra text, with exactly these keys: reading, confidence.',
      'reading: the main odometer total distance as a whole number (drop any tenths digit). Do not use a trip meter (Trip A/B), range, speed, or RPM. If no odometer is readable, 0.',
      'confidence: integer 0 to 100.'
    ].join(' ');
    const raw = await callGeminiJson(env, readerModel(env), prepared, prompt);
    const n = Math.floor(Number(String(raw.reading == null ? '' : raw.reading).replace(/[^0-9.]/g, '')));
    const reading = n > 0 && n < 10000000 ? n : '';
    await audit(env, user.id, 'READ_ODOMETER', reading === '' ? 'none' : 'ok');
    return { ok: true, reading: reading, confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0))) };
  } catch (err) {
    const m = String((err && err.message) || err);
    console.log('BT_ODOMETER_FAILED ' + m.slice(0, 200));
    return { ok: false, message: readerErrorText(m, 'photo') };
  }
}

// Belt and braces: drop anything shaped like an SSN/EIN or a long account number from AI text.
function stripIds(text) {
  return String(text || '').replace(/\b\d{3}-?\d{2}-?\d{4}\b/g, '').replace(/\b\d{2}-\d{7}\b/g, '').replace(/\b\d{8,}\b/g, '').replace(/\s+/g, ' ').trim();
}

function readerErrorText(m, noun) {
  if (m.indexOf('CONFIG_MISSING') !== -1) return 'AI reading is not set up (Gemini key missing). Type it in instead.';
  if (m.indexOf('GEMINI_TIMEOUT') !== -1 || m.indexOf('GEMINI_HTTP_5') !== -1) return 'Gemini is busy or slow right now. Try again in a minute, or type it in.';
  if (m.indexOf('GEMINI_HTTP_429') !== -1) return 'Gemini free-tier limit reached. Try again later, or type it in.';
  if (m.indexOf('UNSUPPORTED_IMAGE') !== -1) return 'Use a JPG, PNG or WebP photo, or a PDF.';
  if (m.indexOf('IMAGE_TOO_LARGE') !== -1) return 'That file is too large (6 MB max). Try a photo instead.';
  if (m.indexOf('IMAGE_MISSING') !== -1) return 'Pick a photo first.';
  return 'AI could not read this ' + noun + '. Try a clearer photo, or type it in.';
}

function extractJsonText(text) {
  text = String(text || '').replace(/^﻿/, '').trim();
  if (!text) return '';
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) text = fenced[1].trim();
  if (parseJsonSafe(text, null)) return text;
  let start = -1, depth = 0, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
    if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0 && start !== -1) return text.slice(start, i + 1);
    }
  }
  return '';
}

// Admin check: can the Worker reach Gemini at all? Text-only, no receipt data.
async function adminAiPing(env) {
  const apiKey = clean(env.GEMINI_API_KEY);
  const out = { ok: true, version: API_VERSION, keyPresent: !!apiKey, keyLength: apiKey.length, checks: [] };
  if (!apiKey) return out;
  const base = 'https://generativelanguage.googleapis.com/v1beta/models';
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
  const run = async (name, url, init, keep) => {
    const t0 = Date.now();
    const row = { name };
    try {
      const res = await fetch(url, Object.assign({ headers, signal: AbortSignal.timeout(15000) }, init || {}));
      const text = await res.text();
      row.status = res.status;
      row.body = keep ? keep(text) : text.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[KEY]').replace(/AQ\.[A-Za-z0-9_-]+/g, '[KEY]').replace(/\s+/g, ' ').slice(0, 160);
    } catch (err) {
      row.error = ((err && err.name) || 'Error') + ': ' + String((err && err.message) || err).slice(0, 120);
    }
    row.seconds = Math.round((Date.now() - t0) / 100) / 10;
    return row;
  };
  const flashNames = (text) => {
    const body = parseJsonSafe(text, {});
    return (body.models || []).filter((m) => (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1)
      .map((m) => String(m.name || '').replace('models/', '')).filter((n) => n.indexOf('flash') !== -1).join(', ');
  };
  const say = (extra) => JSON.stringify(Object.assign({ contents: [{ parts: [{ text: 'Reply with the word OK.' }] }] }, extra || {}));
  const post = (body) => ({ method: 'POST', body });
  out.checks = await Promise.all([
    run('bad model name (should 404 fast)', base + '/no-such-model-xyz:generateContent', post(say())),
    run('flash models with generateContent', base + '?pageSize=200', null, flashNames),
    run('3.5-flash', base + '/gemini-3.5-flash:generateContent', post(say({ generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingLevel: 'low' } } }))),
    run('3.5-flash-lite', base + '/gemini-3.5-flash-lite:generateContent', post(say())),
    run('3.1-flash-lite', base + '/gemini-3.1-flash-lite:generateContent', post(say({ generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingLevel: 'low' } } }))),
    run('flash-latest', base + '/gemini-flash-latest:generateContent', post(say()))
  ]);
  return out;
}

function logAiFailure(code, model, details) {
  const safe = String(details || '').replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]').replace(/AQ\.[A-Za-z0-9_-]+/g, '[REDACTED_API_KEY]').slice(0, 5000);
  console.error('BT_RECEIPT_AI_ERROR code=' + clean(code) + ' model=' + clean(model) + ' details=' + safe);
}

function normalizeReceiptAiFiles(payload) {
  let files = Array.isArray(payload.files) ? payload.files : [];
  if (!files.length && payload.file) files = [payload.file];
  files = files.filter((f) => f && f.base64Data);
  if (!files.length) throw new Error('IMAGE_MISSING');
  return files.slice(0, RECEIPT_AI.maxImageCount);
}

function validateReceiptAiFiles(files) {
  files = Array.isArray(files) ? files : [files];
  if (!files.length) throw new Error('IMAGE_MISSING');
  if (files.length > RECEIPT_AI.maxImageCount) throw new Error('TOO_MANY_IMAGES');
  return files.map((f) => {
    const mimeType = clean(f.mimeType).toLowerCase();
    if (['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'].indexOf(mimeType) === -1) throw new Error('UNSUPPORTED_IMAGE');
    const base64 = String(f.base64Data || '').replace(/^data:[^,]+,/, '').replace(/\s/g, '');
    if (!base64) throw new Error('IMAGE_MISSING');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('IMAGE_INVALID');
    const approxBytes = Math.floor(base64.length * 3 / 4);
    if (!approxBytes || approxBytes > RECEIPT_AI.maxImageBytes) throw new Error('IMAGE_TOO_LARGE');
    return { mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType, base64 };
  });
}

function sanitizeReceiptAiDraft(raw) {
  raw = raw || {};
  const missing = Array.isArray(raw.missingFields)
    ? raw.missingFields.map(clean).filter((val, i, list) => RECEIPT_AI.missingFields.indexOf(val) !== -1 && list.indexOf(val) === i)
    : [];
  const vendor = cleanAiText(raw.vendor, 120);
  let receiptDate = clean(raw.receiptDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDate)) receiptDate = '';
  const invoiceNumber = cleanAiText(raw.invoiceNumber, 80);
  const subtotal = roundMoney(raw.subtotal);
  const salesTax = roundMoney(raw.salesTax);
  const totalAmount = roundMoney(raw.totalAmount);
  const paymentMethod = normalizeReceiptPaymentMethod(raw.paymentMethod);
  let cardLast4 = String(raw.cardLast4 || '').replace(/\D/g, '');
  cardLast4 = cardLast4.length >= 4 ? cardLast4.slice(-4) : '';
  if (paymentMethod !== 'Card') cardLast4 = '';
  let category = clean(raw.category);
  if (RECEIPT_AI.categories.indexOf(category) === -1) category = 'Other';
  let reimbursable = clean(raw.reimbursable);
  if (RECEIPT_AI.reimbursableValues.indexOf(reimbursable) === -1) reimbursable = 'Unknown';
  const confidence = Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0)));

  if (!vendor && missing.indexOf('vendor') === -1) missing.push('vendor');
  if (!receiptDate && missing.indexOf('receiptDate') === -1) missing.push('receiptDate');
  if ((totalAmount === '' || Number(totalAmount) <= 0) && missing.indexOf('totalAmount') === -1) missing.push('totalAmount');
  if (paymentMethod === 'Unknown' && missing.indexOf('paymentMethod') === -1) missing.push('paymentMethod');

  let needsCpaReview = raw.needsCpaReview === true || confidence < 75 || category === 'Meals' || category === 'Other';
  if (missing.indexOf('vendor') !== -1 || missing.indexOf('receiptDate') !== -1 || missing.indexOf('totalAmount') !== -1) needsCpaReview = true;
  let cpaReviewReason = cleanAiText(raw.cpaReviewReason, 280);
  if (needsCpaReview && !cpaReviewReason) {
    cpaReviewReason = missing.length ? 'Missing or uncertain receipt fields: ' + missing.join(', ') + '.' : 'Category or tax treatment is uncertain.';
  }
  if (!needsCpaReview) cpaReviewReason = '';

  return {
    vendor, receiptDate, invoiceNumber,
    subtotal: subtotal === '' ? 0 : subtotal,
    salesTax: salesTax === '' ? 0 : salesTax,
    totalAmount: totalAmount === '' ? 0 : totalAmount,
    paymentMethod, cardLast4, category,
    client: cleanAiText(raw.client, 120), site: cleanAiText(raw.site, 120), notes: cleanAiText(raw.notes, 240),
    reimbursable, confidence, needsCpaReview, cpaReviewReason, missingFields: missing
  };
}

function normalizeReceiptPaymentMethod(value) {
  const raw = clean(value);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'unknown' || lower === 'not shown' || lower === 'not found') return 'Unknown';
  if (lower.indexOf('cash') !== -1) return 'Cash';
  if (lower.indexOf('check') !== -1 || lower.indexOf('cheque') !== -1) return 'Check';
  if (lower.indexOf('ach') !== -1 || lower.indexOf('bank') !== -1 || lower.indexOf('electronic transfer') !== -1) return 'Bank / ACH';
  if (['card', 'visa', 'mastercard', 'amex', 'discover', 'debit', 'credit'].some((w) => lower.indexOf(w) !== -1)) return 'Card';
  if (RECEIPT_AI.paymentMethodValues.indexOf(raw) !== -1) return raw;
  return 'Other';
}

function validateRequestId(requestId) {
  requestId = clean(requestId);
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(requestId)) throw new ApiError('Invalid AI request ID.');
  return requestId;
}

function safeReceiptAiError(err) {
  const m = String((err && err.message) || err || '');
  const tr = m.match(/\[([^\]]*)\]$/);
  const msg = safeReceiptAiErrorText(m);
  return tr && tr[1] ? msg + ' (Tried: ' + tr[1] + ')' : msg;
}

function safeReceiptAiErrorText(m) {
  if (m.indexOf('CONFIG_MISSING') !== -1) return 'Receipt AI is not set up yet (Gemini key missing). Manual entry still works.';
  if (m.indexOf('GEMINI_TIMEOUT') !== -1) return 'Gemini took too long to read this receipt. Try again, try a photo instead of a PDF, or enter it manually.';
  if (m.indexOf('GEMINI_HTTP_400') !== -1) return 'Gemini rejected the receipt request. Manual entry still works.';
  if (m.indexOf('GEMINI_HTTP_401') !== -1) return 'Gemini rejected the API key. Update the GEMINI_API_KEY secret in Cloudflare.';
  if (m.indexOf('GEMINI_HTTP_403') !== -1) return 'Gemini API access was denied. Check the API key and project permissions.';
  if (m.indexOf('GEMINI_HTTP_404') !== -1) return 'The configured Gemini model is unavailable. Check GEMINI_RECEIPT_MODEL.';
  if (m.indexOf('GEMINI_HTTP_429') !== -1) return 'Gemini free-tier limit reached. Try again later or enter the receipt manually.';
  if (m.indexOf('GEMINI_HTTP_5') !== -1) return 'Gemini is temporarily unavailable (' + m.replace(/^.*GEMINI_HTTP_(\d+).*$/, 'HTTP $1') + '). Try again or enter the receipt manually.';
  if (m.indexOf('GEMINI_BAD_JSON') !== -1) return 'Gemini returned an unreadable draft response. Retry once or enter the receipt manually.';
  if (m.indexOf('GEMINI_BAD_RESPONSE') !== -1) return 'Gemini returned an incomplete response. Retry once or enter the receipt manually.';
  if (m.indexOf('UNSUPPORTED_IMAGE') !== -1) return 'AI reading supports JPG, PNG, and WebP photos and PDFs.';
  if (m.indexOf('TOO_MANY_IMAGES') !== -1) return 'AI reading supports up to 4 receipt photos at a time.';
  if (m.indexOf('IMAGE_TOO_LARGE') !== -1) return 'Receipt file is too large for AI reading (6 MB max). Use a smaller file or continue manually.';
  if (m.indexOf('GEMINI_BLOCKED') !== -1) return 'Gemini could not analyze this image. Manual entry remains available.';
  return 'AI could not read this receipt. Manual entry remains available.';
}

function taxFormErrorText(m) {
  if (m.indexOf('CONFIG_MISSING') !== -1) return 'AI reading is not set up (Gemini key missing). Type the numbers in instead.';
  if (m.indexOf('GEMINI_TIMEOUT') !== -1 || m.indexOf('GEMINI_HTTP_5') !== -1) return 'Gemini is busy or slow right now. Try again in a minute, or type the numbers in.';
  if (m.indexOf('GEMINI_HTTP_429') !== -1) return 'Gemini free-tier limit reached. Try again later, or type the numbers in.';
  if (m.indexOf('UNSUPPORTED_IMAGE') !== -1) return 'Use a JPG, PNG or WebP photo, or a PDF.';
  if (m.indexOf('IMAGE_TOO_LARGE') !== -1) return 'That file is too large (6 MB max). Try a photo instead.';
  if (m.indexOf('IMAGE_MISSING') !== -1) return 'Pick a photo or PDF of the form first.';
  return 'AI could not read this form. Try a clearer photo, or type the numbers in.';
}

/* ------------------------------------------------------------------ */
/* CSV export and nightly backup                                        */
/* ------------------------------------------------------------------ */

async function exportCsv(env, user, table) {
  if (EXPORT_TABLES.indexOf(table) === -1) {
    return json({ ok: false, message: 'Pick one of: ' + EXPORT_TABLES.join(', ') }, 400);
  }
  const res = await env.DB.prepare('SELECT * FROM ' + table + ' WHERE user_id = ? ORDER BY rowid').bind(user.id).all();
  const rows = (res.results || []).map((r) => { const copy = Object.assign({}, r); delete copy.user_id; return copy; });
  if (table === 'receipts') {
    const names = {};
    parseAssets((await getSettings(env, user))[ASSETS_KEY]).forEach((a) => { names[a.id] = a.name; });
    rows.forEach((r) => { r.asset_name = names[r.asset_id] || ''; });
  }
  const cols = rows.length ? Object.keys(rows[0]) : await tableColumns(env, table);
  const lines = [cols.map(csvCell).join(',')].concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')));
  await audit(env, user.id, 'EXPORT_CSV', table + ' rows=' + rows.length);
  const filename = 'bandito-' + table.replace(/_/g, '-') + '-' + dateKey(new Date(), env) + '.csv';
  return new Response('﻿' + lines.join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + filename + '"',
      'Cache-Control': 'no-store'
    }
  });
}

async function tableColumns(env, table) {
  const res = await env.DB.prepare('PRAGMA table_info(' + table + ')').all();
  return (res.results || []).map((r) => r.name).filter((n) => n !== 'user_id');
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Stop spreadsheet apps from running cell text as a formula.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function runNightlyBackup(env) {
  const dump = { createdAt: new Date().toISOString(), apiVersion: API_VERSION, tables: {} };
  for (const table of BACKUP_TABLES) {
    const res = await env.DB.prepare('SELECT * FROM ' + table).all();
    dump.tables[table] = res.results || [];
  }
  const day = new Date().toISOString().slice(0, 10);
  await env.FILES.put('backups/db-' + day + '.json', JSON.stringify(dump), { httpMetadata: { contentType: 'application/json' } });

  const cutoff = new Date(Date.now() - BACKUP_KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  const listed = await env.FILES.list({ prefix: 'backups/' });
  const old = (listed.objects || []).map((o) => o.key).filter((k) => {
    const m = k.match(/db-(\d{4}-\d{2}-\d{2})\.json$/);
    return m && m[1] < cutoff;
  });
  if (old.length) await env.FILES.delete(old);
  await audit(env, null, 'NIGHTLY_BACKUP', 'backups/db-' + day + '.json');
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function audit(env, userId, action, details) {
  await env.DB.prepare('INSERT INTO audit_log (user_id, timestamp, action, details) VALUES (?, ?, ?, ?)')
    .bind(userId, nowStamp(env), action, String(details || '').slice(0, 500)).run();
}

function json(data, status) {
  return new Response(JSON.stringify(data || {}), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

function clean(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function v(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function dbValue(value) {
  return value === '' || value === undefined ? null : value;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return '';
  const num = Number(String(value).replace(/[^0-9.-]/g, ''));
  return isNaN(num) ? '' : num;
}

function reportNumber(value) {
  const n = toNumber(value);
  return n === '' ? 0 : Number(n);
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function roundMoney(value) {
  const n = toNumber(value);
  if (n === '' || Number(n) < 0) return '';
  return Math.round(Number(n) * 100) / 100;
}

function cleanAiText(value, max) {
  return clean(value).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').slice(0, max);
}

function calculateMiles(startOdo, endOdo) {
  if (startOdo === '' || endOdo === '') return '';
  const miles = Number(endOdo) - Number(startOdo);
  return miles >= 0 ? miles : '';
}

function calculateHours(startTime, endTime) {
  if (!startTime || !endTime) return '';
  const start = new Date(startTime);
  const end = new Date(endTime);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return '';
  const hours = (end.getTime() - start.getTime()) / 36e5;
  return hours >= 0 ? Math.round(hours * 100) / 100 : '';
}

function calculateBillableDays(startDate, endDate) {
  if (!startDate && !endDate) return '';
  const start = parseDay(startDate || endDate);
  const end = parseDay(endDate || startDate);
  if (start === null || end === null) return '';
  const days = Math.floor((end - start) / 86400000) + 1;
  return days > 0 ? days : '';
}

function parseDay(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function calculateEstimatedPay(payType, billableDays, rate, hours) {
  if (rate === '' || rate === null || rate === undefined) return '';
  const type = String(payType || '').toLowerCase();
  let estimate = '';
  if (type.indexOf('day') !== -1 && billableDays !== '') estimate = Number(billableDays) * Number(rate);
  if (type.indexOf('hour') !== -1 && hours !== '') estimate = Number(hours) * Number(rate);
  return estimate === '' ? '' : Math.round(estimate * 100) / 100;
}

function dateInRange(value, minDate) {
  if (!value) return false;
  const date = new Date(value);
  if (isNaN(date.getTime())) return false;
  return date >= minDate;
}

function zoneParts(date, env) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: clean(env.APP_TIMEZONE) || 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  const p = {};
  fmt.formatToParts(date).forEach((part) => { p[part.type] = part.value; });
  return p;
}

function nowStamp(env) {
  const p = zoneParts(new Date(), env);
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}

function dateKey(value, env) {
  if (!value) return '';
  if (value instanceof Date) {
    const p = zoneParts(value, env);
    return p.year + '-' + p.month + '-' + p.day;
  }
  const raw = clean(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const d = new Date(raw);
  if (isNaN(d.getTime())) return '';
  const p = zoneParts(d, env);
  return p.year + '-' + p.month + '-' + p.day;
}

function makeId(prefix) {
  return prefix + '-' + crypto.randomUUID().slice(0, 8).toUpperCase();
}

// IDs from the app: letters, numbers, dashes, underscores only.
function validRecordId(id) {
  id = clean(id);
  return /^[A-Za-z0-9_-]{4,80}$/.test(id) ? id : '';
}

function cleanFileName(name) {
  return String(name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function parseJsonSafe(text, fallback) {
  try { return JSON.parse(String(text || '')); } catch (err) { return fallback; }
}

function base64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') {
    try { return Uint8Array.fromBase64(b64); } catch (err) { throw new ApiError('Uploaded file is not valid.'); }
  }
  let bin;
  try { bin = atob(b64); } catch (err) { throw new ApiError('Uploaded file is not valid.'); }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToText(s) {
  return new TextDecoder().decode(b64urlToBytes(s));
}
