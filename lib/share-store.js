'use strict';
// Temporary 3D links (user, 4 Dec 2026: «bir martalik, 10 kun», no Telegram, no Vercel Blob). The app sends the compact 3D data
// (both levels, gzip as base64, made by minar-app/share3d.js) in pieces of <= 3 MB straight to api/share3d; each piece is kept in
// Upstash Redis with a 10-day expiry, so the link and everything behind it disappears by itself. Nothing goes to Telegram.
//   m3d:<id>                 manifest {v, name, lang, text, created, until, done, levels:{full:{meta,parts}, lite:{meta,parts}}}
//   m3d:<id>:<level>:<n>     one piece of that level, base64 (pieces decode separately; their bytes joined = the gzip)
const crypto = require('crypto');
const kv = require('./kv');

const TTL = 10 * 24 * 3600;                 // seconds
const PIECE = 3000000;                       // base64 characters per piece (multiple of 4, under the 4.5 MB request limit)
const MAX_PARTS = 24, MAX_TOTAL = 60000000;  // per level / all pieces together (characters)
const LEVELS = ['full', 'lite'];
const ID = /^r[0-9a-f]{32}$/;

const key = (id, level, n) => 'm3d:' + id + (level ? ':' + level + ':' + n : '');
const isId = (id) => ID.test(String(id || ''));

// {name, lang, text, levels:{full:{meta,parts}, lite:{meta,parts}}} -> {id, until}
async function start(o) {
  const levels = {};
  for (const level of LEVELS) {
    const L = o && o.levels && o.levels[level];
    const parts = Number(L && L.parts);
    if (!L || !L.meta || typeof L.meta !== 'object' || !Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS) throw new Error('bad-level');
    levels[level] = { meta: L.meta, parts };
  }
  const id = 'r' + crypto.randomBytes(16).toString('hex'), created = Date.now();
  const m = { v: 2, name: String(o.name || 'Minar').slice(0, 200), lang: String(o.lang || 'ru').slice(0, 5),
    text: o.text && typeof o.text === 'object' ? o.text : {}, created, until: created + TTL * 1000, done: false, levels };
  const json = JSON.stringify(m);
  if (json.length > 200000) throw new Error('bad-meta');
  await kv.cmd('SET', key(id), json, 'EX', TTL);
  return { id, until: m.until };
}

async function manifest(id) {
  if (!isId(id)) return null;
  const raw = await kv.cmd('GET', key(id));
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// One piece. Expires with the manifest (same moment), so nothing is left behind.
async function part(id, level, n, data) {
  const m = await manifest(id);
  if (!m) throw new Error('no-share');
  if (m.done) throw new Error('already-done');
  const L = m.levels[level];
  if (!L || !Number.isInteger(n) || n < 0 || n >= L.parts) throw new Error('bad-part');
  if (typeof data !== 'string' || !data.length || data.length > PIECE || data.length % 4 && n < L.parts - 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('bad-data');
  const left = Math.max(1, Math.round((m.until - Date.now()) / 1000));
  await kv.cmd('SET', key(id, level, n), data, 'EX', left);
}

// Every piece arrived -> the link opens. Pieces of all levels together stay under MAX_TOTAL characters.
async function done(id) {
  const m = await manifest(id);
  if (!m) throw new Error('no-share');
  const keys = [];
  for (const level of LEVELS) for (let n = 0; n < m.levels[level].parts; n++) keys.push(key(id, level, n));
  const lens = await kv.pipe(keys.map((k) => ['STRLEN', k]));
  if (lens.some((x) => !Number(x))) throw new Error('missing-part');
  if (lens.reduce((s, x) => s + Number(x), 0) > MAX_TOTAL) throw new Error('too-big');
  m.done = true;
  const left = Math.max(1, Math.round((m.until - Date.now()) / 1000));
  await kv.cmd('SET', key(id), JSON.stringify(m), 'EX', left);
  return m;
}

async function piece(id, level, n) {
  if (!isId(id) || !LEVELS.includes(level) || !Number.isInteger(n) || n < 0 || n >= MAX_PARTS) return null;
  const s = await kv.cmd('GET', key(id, level, n));
  return s ? Buffer.from(s, 'base64') : null;
}

module.exports = { TTL, PIECE, LEVELS, isId, start, part, done, manifest, piece, configured: kv.configured };
