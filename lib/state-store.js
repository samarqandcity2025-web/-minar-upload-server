'use strict';
// One small JSON document (accounts, the bot's recipients …) kept in Upstash Redis (user, 4 Dec 2026: «akkauntlarni ham Redis'ga
// ko'chir»). It used to be a file in Vercel Blob, and every read listed the Blob store: on the Hobby plan that used up the monthly
// operations and Vercel suspended the store, so sign-in, file sending and the bot stopped. Redis has 500 000 commands a month.
//
// Moving over: the first read copies the old Blob document into Redis. If Blob cannot be read at that moment (suspended), Redis
// starts with what it gets from now on and is marked «migrated: false»; at most every 10 minutes a later read tries Blob again and
// MERGES the old document in (the Redis copy wins for the same key), so nobody's old account is lost once Blob opens again.
// Without Redis settings (local tests, a server not yet connected) the old Blob behaviour is used unchanged.
const kv = require('./kv');

const RETRY = 10 * 60e3;

function make({ key, blobPrefix, empty, merge }) {
  const strip = (doc) => { const d = Object.assign({}, doc); delete d.migrated; delete d.triedAt; return Object.assign(empty(), d); };

  async function fromBlob() {
    if (!process.env.BLOB_READ_WRITE_TOKEN) return null;           // no Blob at all: nothing to move
    const { list } = require('@vercel/blob');
    const { blobs } = await list({ prefix: blobPrefix });
    if (!blobs.length) return empty();
    blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    const r = await fetch(blobs[0].url, { cache: 'no-store' });
    if (!r.ok) throw new Error('blob-fetch-' + r.status);
    return Object.assign(empty(), await r.json());
  }

  async function blobSave(state) {
    const { put, list, del } = require('@vercel/blob');
    const old = (await list({ prefix: blobPrefix })).blobs.map((b) => b.url);
    await put(blobPrefix + 'v.json', JSON.stringify(state), { access: 'public', addRandomSuffix: true, contentType: 'application/json' });
    if (old.length) { try { await del(old); } catch {} }
  }

  async function read() { const raw = await kv.cmd('GET', key); try { return raw ? JSON.parse(raw) : null; } catch { return null; } }

  async function load() {
    if (!kv.configured()) return (await fromBlob()) || empty();
    const doc = await read();
    if (doc && doc.migrated !== false) return strip(doc);
    if (doc && Date.now() - (doc.triedAt || 0) < RETRY) return strip(doc);
    let old = null, failed = false;
    try { old = await fromBlob(); } catch { failed = true; }
    if (!failed) {
      const data = doc ? merge(strip(doc), old || empty()) : (old || empty());
      await kv.cmd('SET', key, JSON.stringify(Object.assign({}, data, { migrated: true })));
      return data;
    }
    const data = doc ? strip(doc) : empty();
    await kv.cmd('SET', key, JSON.stringify(Object.assign({}, data, { migrated: false, triedAt: Date.now() })));
    return data;
  }

  async function save(state) {
    if (!kv.configured()) return blobSave(state);
    const prev = await read();
    const flags = prev && prev.migrated === false ? { migrated: false, triedAt: prev.triedAt || 0 } : { migrated: true };
    await kv.cmd('SET', key, JSON.stringify(Object.assign({}, strip(state), flags)));
  }

  return { load, save };
}

module.exports = { make };
