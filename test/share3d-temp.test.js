// Temporary 3D links (user, 4 Dec 2026: «bir martalik, 10 kun», no Telegram, no Blob): pieces go to Redis with a 10-day expiry,
// the link opens the page and the pieces join into the original bytes; a forged link, an unfinished upload and an expired one
// do not open. Upstash Redis is an in-memory REST fake with expiry.
const { test } = require('node:test'), assert = require('node:assert/strict');
const crypto = require('crypto');
// '@vercel/blob' stand-in that fails loudly: the temporary link must never touch Blob.
const Module = require('module'), resolve = Module._resolveFilename;
const noBlob = new Proxy({}, { get: () => () => { throw Error('Blob used'); } });
Module._resolveFilename = function (req, ...rest) { return req === '@vercel/blob' ? '@vercel/blob' : resolve.call(this, req, ...rest); };
require.cache['@vercel/blob'] = { id: '@vercel/blob', filename: '@vercel/blob', loaded: true, exports: noBlob };

const redis = new Map(); let now = Date.now();
const realNow = Date.now; Date.now = () => now;
function run([c, k, ...a]) {
  const e = redis.get(k), live = e && (!e.exp || e.exp > now) ? e : null;
  if (!live && e) redis.delete(k);
  switch (c) {
    case 'SET': { const i = a.indexOf('EX'); redis.set(k, { v: String(a[0]), exp: i >= 0 ? now + Number(a[i + 1]) * 1000 : 0 }); return 'OK'; }
    case 'GET': return live ? live.v : null;
    case 'STRLEN': return live ? live.v.length : 0;
    default: throw Error('unknown ' + c);
  }
}
let telegramCalls = 0;
global.fetch = async (url, opt) => {
  if (String(url).startsWith('https://kv.test/pipeline')) return { ok: true, json: async () => JSON.parse(opt.body).map((x) => ({ result: run(x) })) };
  telegramCalls++; throw Error('unexpected fetch ' + url);
};
Object.assign(process.env, { MINAR_APP_KEY: 'app', TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: '1', KV_REST_API_URL: 'https://kv.test', KV_REST_API_TOKEN: 't' });
const share = require('../api/share3d'), view = require('../api/view3d');

const post = async (body) => { let status = 0, json = null; const res = { setHeader() {}, status(s) { status = s; return this; }, json(j) { json = j; return this; }, end() { return this; } };
  await share({ method: 'POST', body: Object.assign({ appKey: 'app' }, body), headers: { host: 'srv.test', 'x-forwarded-proto': 'https' } }, res); return { status, json }; };
const get = async (query) => { let status = 0, body = null; const h = {}; const res = { setHeader(k, v) { h[k] = v; }, status(s) { status = s; return this; }, end(b) { body = b; return this; } };
  await view({ method: 'GET', query }, res); return { status, body, h }; };

// what the app sends: base64 of gzip bytes per level, cut into 3 000 000-character pieces
function payload() {
  const full = crypto.randomBytes(5 * 1024 * 1024), lite = crypto.randomBytes(700 * 1024);
  return { full, lite, levels: { full: { meta: { n: 1 }, data: full.toString('base64') }, lite: { meta: { n: 2 }, data: lite.toString('base64') } } };
}
async function upload(p) {
  const pieces = {};
  for (const level of ['full', 'lite']) { const s = p.levels[level].data; pieces[level] = []; for (let at = 0; at < s.length; at += 3000000) pieces[level].push(s.slice(at, at + 3000000)); }
  const st = await post({ action: 'start', name: 'Blok-1', lang: 'uz', text: {}, levels: { full: { meta: p.levels.full.meta, parts: pieces.full.length }, lite: { meta: p.levels.lite.meta, parts: pieces.lite.length } } });
  assert.equal(st.status, 200, JSON.stringify(st.json));
  for (const level of ['full', 'lite']) for (let n = 0; n < pieces[level].length; n++) assert.equal((await post({ action: 'part', id: st.json.id, level, n, data: pieces[level][n] })).status, 200);
  return { id: st.json.id, pieces };
}

test('a temporary link: pieces join into the original bytes, nothing goes to Telegram, 10 days', async () => {
  const p = payload(), { id, pieces } = await upload(p);
  assert.equal(pieces.full.length, 3);
  const done = await post({ action: 'done', id });
  assert.equal(done.status, 200);
  assert.match(done.json.url, /^https:\/\/srv\.test\/3d\/r[0-9a-f]{32}\.[A-Za-z0-9_-]+$/);
  assert.equal(Math.round((done.json.until - now) / 864e5), 10);
  const k = done.json.url.split('/3d/')[1], sig = k.split('.')[1];
  const page = await get({ k });
  assert.equal(page.status, 200);
  assert.match(String(page.body), /LEVELS=/);
  for (const level of ['full', 'lite']) {
    const bufs = [];
    for (let n = 0; n < pieces[level].length; n++) { const r = await get({ r: id, l: level, n: String(n), s: sig }); assert.equal(r.status, 200); bufs.push(r.body); }
    assert.ok(Buffer.concat(bufs).equals(p[level]), level + ' bytes intact');
  }
  assert.equal(telegramCalls, 0, 'no call to Telegram or Blob');
  assert.equal((await get({ r: id, l: 'full', n: '0', s: (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1) })).status, 404, 'a forged signature');
  assert.equal((await get({ k: id + '.00' })).status, 404);
  now += 10 * 864e5 + 1000;
  assert.equal((await get({ k })).status, 410, 'after 10 days the link is gone');
  assert.equal((await get({ r: id, l: 'full', n: '0', s: sig })).status, 410);
  now = realNow.call(Date);
});

test('an unfinished upload does not open; done refuses a missing piece; bad input is refused', async () => {
  const p = payload(), st = await post({ action: 'start', name: 'x', levels: { full: { meta: {}, parts: 2 }, lite: { meta: {}, parts: 1 } } });
  const id = st.json.id;
  await post({ action: 'part', id, level: 'full', n: 0, data: p.levels.full.data.slice(0, 3000000) });
  assert.equal((await post({ action: 'done', id })).json.error, 'missing-part');
  assert.equal((await post({ action: 'part', id, level: 'full', n: 5, data: 'AAAA' })).status, 400);
  assert.equal((await post({ action: 'part', id, level: 'full', n: 1, data: 'not base64!' })).status, 400);
  assert.equal((await post({ action: 'part', id: 'r' + '0'.repeat(32), level: 'full', n: 0, data: 'AAAA' })).json.error, 'no-share');
  assert.equal((await post({ action: 'start', levels: { full: { meta: {}, parts: 99 }, lite: { meta: {}, parts: 1 } } })).status, 400);
  const sig = require('../lib/tg-store').sign(id);
  assert.equal((await get({ k: id + '.' + sig })).status, 410, 'not finished = not opened');
  let status = 0; const res = { setHeader() {}, status(s) { status = s; return this; }, json() { return this; }, end() { return this; } };
  await share({ method: 'POST', body: { appKey: 'wrong', action: 'start' }, headers: {} }, res);
  assert.equal(status, 401);
});
