'use strict';
// Minar accounts kept on the server (user, 23 Oct 2026: a registration must survive app updates and
// work on other computers). One small JSON document in Upstash Redis (key minar:accounts; until 4 Dec 2026 a file in Vercel Blob).
// Passwords are never stored: only a PBKDF2-SHA256 hash with a per-account salt and a server-side
// secret (MINAR_ACCOUNT_PEPPER, falling back to the bot token), so the blob alone cannot be cracked.
const crypto = require('crypto');
const phone = require('./phone-code');

const PREFIX = 'minar-accounts/state-';

function pepper() { return process.env.MINAR_ACCOUNT_PEPPER || process.env.TELEGRAM_BOT_TOKEN || ''; }

function hash(password, salt) {
  return crypto.pbkdf2Sync(String(password) + '\u0000' + pepper(), Buffer.from(salt, 'hex'), 120000, 32, 'sha256').toString('hex');
}

// Kept in Redis since 4 Dec 2026 (lib/state-store: the old Blob copy is moved over / merged in; the Redis account wins for the
// same login). Without Redis settings the Blob file is used as before.
const doc = require('./state-store').make({
  key: 'minar:accounts', blobPrefix: PREFIX, empty: () => ({ accounts: {}, deleted: {} }),
  // «deleted»: logins removed in the admin panel (9 Dec 2026) — an old Blob copy merged in later must not bring them back.
  merge: (cur, old) => {
    const gone = cur.deleted || {}, accounts = Object.assign({}, (old && old.accounts) || {});
    for (const k of Object.keys(gone)) delete accounts[k];
    return { accounts: Object.assign(accounts, cur.accounts || {}), deleted: gone };
  },
});

async function load() {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !require('./kv').configured()) throw new Error('blob-not-configured');
  const data = await doc.load();
  return { accounts: (data && data.accounts) || {}, deleted: (data && data.deleted) || {} };
}

const save = (state) => doc.save({ accounts: state.accounts || {}, deleted: state.deleted || {} });

// Registration profile (user, 23 Oct 2026): first name, last name, phone and e-mail. Shown with
// every file in Telegram. Only short trimmed strings are kept; anything else is dropped.
function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const s = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const out = { firstName: s(p.firstName, 60), lastName: s(p.lastName, 60), phone: s(p.phone, 30), email: s(p.email, 120) };
  return Object.values(out).some(Boolean) ? out : null;
}

// A new registration proves its phone with the code from the Minar bot (user, 2 Nov 2026; lib/phone-code), and one
// phone number opens one account. Accounts made before stay as they are.
// The phone is proved either by the bot code itself or by the one-hour proof that checkPhone gave for it.
const usedPhone = (state, d) => Object.values(state.accounts).some((a) => a.profile && phone.normalize(a.profile.phone) === d);
async function register(login, password, consentAt, profile, phoneCode, phoneProof) {
  const key = login.toLowerCase();
  const prof = cleanProfile(profile);
  const proof = phoneProof ? phone.checkProof(prof && prof.phone, phoneProof) : phone.check(prof && prof.phone, phoneCode);
  if (!proof.ok) return proof;
  const state = await load();
  if (state.accounts[key]) return { ok: false, error: 'exists' };
  if (usedPhone(state, proof.phone)) return { ok: false, error: 'phone-exists' };
  const salt = crypto.randomBytes(16).toString('hex');
  delete state.deleted[key];
  state.accounts[key] = { login, salt, hash: hash(password, salt), profile: prof, phoneVerifiedAt: new Date().toISOString(), consentAt: consentAt || new Date().toISOString(), createdAt: new Date().toISOString() };
  await save(state);
  return { ok: true, login };
}

// Step 1 of the registration screen: the bot code is right and the number is free -> a proof for step 2.
async function checkPhone(number, code) {
  const r = phone.check(number, code);
  if (!r.ok) return r;
  if (usedPhone(await load(), r.phone)) return { ok: false, error: 'phone-exists' };
  return { ok: true, phone: r.phone, proof: phone.proofFor(r.phone) };
}

// The app's own offline verifier: PBKDF2-SHA256(password, clientSalt, 100000) — same as minar-upload.js.
function clientVerifier(password, clientSalt) {
  return crypto.pbkdf2Sync(String(password), Buffer.from(clientSalt, 'hex'), 100000, 32, 'sha256').toString('hex');
}
const sealVerifier = (v) => crypto.createHmac('sha256', pepper()).update(String(v).toLowerCase()).digest('hex');

// An account made before server accounts existed lives only in one app's storage, and that app
// keeps no password — only its verifier. Importing the verifier moves it to the server, so the same
// login and password work everywhere (user, 23 Oct 2026).
async function importVerifier(login, clientSalt, verifier, consentAt, profile) {
  if (!/^[0-9a-f]{32}$/i.test(clientSalt || '') || !/^[0-9a-f]{64}$/i.test(verifier || '')) return { ok: false, error: 'bad-payload' };
  const key = login.toLowerCase();
  const state = await load();
  if (state.accounts[key]) return { ok: false, error: 'exists' };
  delete state.deleted[key];
  state.accounts[key] = { login, clientSalt, verifier: sealVerifier(verifier), profile: cleanProfile(profile), consentAt: consentAt || new Date().toISOString(), createdAt: new Date().toISOString(), imported: true };
  await save(state);
  return { ok: true, login };
}

const same = (x, y) => { const a = Buffer.from(x, 'hex'), b = Buffer.from(y, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); };

async function login(login, password) {
  const acc = (await load()).accounts[String(login || '').toLowerCase()];
  if (!acc) return { ok: false, error: 'no-account' };
  const good = acc.hash ? same(hash(password, acc.salt), acc.hash) : same(sealVerifier(clientVerifier(password, acc.clientSalt)), acc.verifier);
  if (!good) return { ok: false, error: 'invalid-credentials' };
  return { ok: true, login: acc.login, consentAt: acc.consentAt, profile: acc.profile || null };
}

// Profile of a login for the Telegram caption (null when unknown or not set).
async function profileOf(login) {
  const acc = (await load()).accounts[String(login || '').toLowerCase()];
  return (acc && acc.profile) || null;
}

module.exports = { register, checkPhone, login, importVerifier, profileOf, cleanProfile };
