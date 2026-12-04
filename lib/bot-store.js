'use strict';
// Recipient list for the Telegram bot, one small JSON document in Upstash Redis (key minar:bot; until 4 Dec 2026 a
// file in Vercel Blob). Env TELEGRAM_CHAT_ID recipients are fixed
// ("asosiy") and always included; the bot manages only the stored ones.
const crypto = require('crypto');

const PREFIX = 'minar-bot/state-';

// helpers: assistant admins appointed by the owner in the bot (user, 2 Nov 2026): they receive files and may add people, never remove.
function empty() { return { recipients: [], pending: [], seen: [], awaiting: {}, helpers: [] }; }

function splitIds(v) { return String(v || '').split(/[\s,;]+/).filter(Boolean); }

// Fixed recipients from Vercel env: "6156628475, 123456789".
function envChats() { return splitIds(process.env.TELEGRAM_CHAT_ID); }

// Owners («katta admin») manage everything. Default: the first fixed recipient.
function admins() {
  const a = splitIds(process.env.TELEGRAM_ADMIN_ID);
  return a.length ? a : envChats().slice(0, 1);
}

function webhookSecret() {
  return crypto.createHash('sha256').update('minar-webhook:' + (process.env.TELEGRAM_BOT_TOKEN || '')).digest('hex').slice(0, 48);
}

// Kept in Redis since 4 Dec 2026 (lib/state-store; the old Blob copy is moved over). Merging an old copy that arrives late:
// lists are joined (by id), «awaiting» answers of the Redis copy win.
const byId = (a, b) => { const out = [...(a || [])], seen = new Set(out.map((x) => String(x && x.id !== undefined ? x.id : x))); for (const x of b || []) { const k = String(x && x.id !== undefined ? x.id : x); if (!seen.has(k)) { seen.add(k); out.push(x); } } return out; };
const doc = require('./state-store').make({
  key: 'minar:bot', blobPrefix: PREFIX, empty,
  merge: (cur, old) => Object.assign(empty(), old, cur, {
    recipients: byId(cur.recipients, old.recipients), pending: byId(cur.pending, old.pending), seen: byId(cur.seen, old.seen),
    helpers: byId(cur.helpers, old.helpers), awaiting: Object.assign({}, old.awaiting, cur.awaiting),
  }),
});

async function load() {
  if (!process.env.BLOB_READ_WRITE_TOKEN && !require('./kv').configured()) return empty();
  return doc.load();
}

const save = (state) => doc.save(state);

// Every chat that should receive uploaded files (fixed + added through the bot).
async function allChats() {
  const ids = envChats();
  try {
    for (const r of (await load()).recipients) if (!ids.includes(String(r.id))) ids.push(String(r.id));
  } catch {}
  return ids;
}

module.exports = { load, save, envChats, admins, webhookSecret, allChats, empty };
