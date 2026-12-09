'use strict';
// Files to the company Telegram without Vercel Blob (user, 9 Dec 2026: the Blob store was suspended, so uploaded drawings
// stopped reaching the bot; «serverga saqlanmasin, serverdan Telegramga yuborsin, serverdan o'chib ketsin»).
// The app sends the file in base64 pieces of <= 3 000 000 characters (under the 4.5 MB request limit); each piece waits in
// Upstash Redis only until the last one arrives. «done» joins them, sends the document to Telegram and DELETES every key at
// once — whether Telegram accepted it or not (on a failure the app keeps the file in its own queue and starts again).
// Everything also expires by itself after one hour, so an interrupted upload never stays on the server.
//   mfile:<id>        manifest {login, profile, name, time, size, parts, created}
//   mfile:<id>:<n>    piece n (base64; pieces decode separately, their bytes joined = the file)
const crypto = require('crypto');
const kv = require('./kv');

const TTL = 3600;                          // seconds: the longest a piece can stay
const PIECE = 3000000;                     // base64 characters per piece (multiple of 4)
const MAX_BYTES = 20 * 1024 * 1024;        // same limit as the app (MAX_BYTES in minar-upload.js)
const MAX_PARTS = Math.ceil(MAX_BYTES / (PIECE / 4 * 3)) + 1;
const ID = /^f[0-9a-f]{32}$/;

const key = (id, n) => 'mfile:' + id + (n === undefined ? '' : ':' + n);
const isId = (id) => ID.test(String(id || ''));

async function start(o) {
  const name = String((o && o.name) || '').slice(0, 300);
  const size = Number(o && o.size), parts = Number(o && o.parts);
  if (!name) throw new Error('bad-payload');
  if (!Number.isInteger(size) || size < 1 || size > MAX_BYTES) throw new Error('bad-size');
  if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS || parts !== Math.ceil(size / (PIECE / 4 * 3))) throw new Error('bad-parts');
  const id = 'f' + crypto.randomBytes(16).toString('hex');
  const m = { login: String(o.login || '').slice(0, 100), profile: o.profile && typeof o.profile === 'object' ? o.profile : null,
    name, time: o.time, size, parts, created: Date.now() };
  const json = JSON.stringify(m);
  if (json.length > 20000) throw new Error('bad-payload');
  await kv.cmd('SET', key(id), json, 'EX', TTL);
  return { id };
}

async function manifest(id) {
  if (!isId(id)) return null;
  const raw = await kv.cmd('GET', key(id));
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

async function part(id, n, data) {
  const m = await manifest(id);
  if (!m) throw new Error('no-file');
  if (!Number.isInteger(n) || n < 0 || n >= m.parts) throw new Error('bad-part');
  if (typeof data !== 'string' || !data.length || data.length > PIECE || (n < m.parts - 1 && data.length !== PIECE) || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('bad-data');
  await kv.cmd('SET', key(id, n), data, 'EX', TTL);
}

// Every key of this file, so «done» can delete all of them.
const keys = (id, m) => [key(id), ...Array.from({ length: m.parts }, (_, n) => key(id, n))];
async function drop(id, m) { try { await kv.cmd('DEL', ...keys(id, m || { parts: MAX_PARTS })); } catch {} }

// -> {m, bytes}; the caller sends them and then calls drop().
async function take(id) {
  const m = await manifest(id);
  if (!m) throw new Error('no-file');
  const bufs = [];
  for (let n = 0; n < m.parts; n++) {       // one piece per request (each <= 3 MB), never one huge reply
    const d = await kv.cmd('GET', key(id, n));
    if (!d) { await drop(id, m); throw new Error('missing-part'); }
    bufs.push(Buffer.from(d, 'base64'));
  }
  const bytes = Buffer.concat(bufs);
  if (bytes.length !== m.size) { await drop(id, m); throw new Error('bad-size'); }
  return { m, bytes };
}

module.exports = { start, part, take, drop, manifest, isId, key, TTL, PIECE, MAX_BYTES, MAX_PARTS };
