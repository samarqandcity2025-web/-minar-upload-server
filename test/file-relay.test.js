// Files to Telegram without Vercel Blob (user, 9 Dec 2026: «serverga saqlanmasin, serverdan Telegramga yuborsin, serverdan
// o'chib ketsin»). The pieces arrive, the document reaches every chat with the right bytes and caption, and afterwards NOTHING
// of the file is left in Redis — also when Telegram refuses it. Old programs (blobUrl) are untouched.
const { test } = require('node:test'), assert = require('node:assert/strict');

const Module = require('module'), resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === '@vercel/blob' ? '@vercel/blob' : resolve.call(this, req, ...rest); };
require.cache['@vercel/blob'] = { id: '@vercel/blob', filename: '@vercel/blob', loaded: true, exports: { list: async () => ({ blobs: [] }), put: async () => { throw Error('no put'); }, del: async () => {} } };

const redis = new Map(), ttl = new Map();
function run([c, k, ...a]) {
  switch (c) {
    case 'SET': if (a.includes('NX') && redis.has(k)) return null; redis.set(k, String(a[0])); if (a.includes('EX')) ttl.set(k, Number(a[a.indexOf('EX') + 1])); return 'OK';
    case 'GET': return redis.has(k) ? redis.get(k) : null;
    case 'DEL': { let n = 0; for (const x of [k, ...a]) if (redis.delete(x)) { ttl.delete(x); n++; } return n; }
    default: throw Error('unknown ' + c);
  }
}
let sent = [], tgFail = false;
global.fetch = async (url, opt) => {
  url = String(url);
  if (url.startsWith('https://kv.test/pipeline')) return { ok: true, json: async () => JSON.parse(opt.body).map((x) => ({ result: run(x) })) };
  if (url.includes('api.telegram.org') && url.endsWith('/sendDocument')) {
    const f = opt.body, doc = f.get('document');
    const bytes = typeof doc === 'string' ? null : Buffer.from(await doc.arrayBuffer());
    if (tgFail) return { ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: test' }) };
    sent.push({ chat: f.get('chat_id'), caption: f.get('caption'), bytes, fileId: typeof doc === 'string' ? doc : null, name: doc && doc.name });
    return { ok: true, json: async () => ({ ok: true, result: { document: { file_id: 'FILE1' } } }) };
  }
  throw Error('unexpected fetch ' + url);
};
Object.assign(process.env, { KV_REST_API_URL: 'https://kv.test', KV_REST_API_TOKEN: 't', TELEGRAM_BOT_TOKEN: '1:x', MINAR_APP_KEY: 'key', TELEGRAM_CHAT_ID: '100, 200' });
delete process.env.BLOB_READ_WRITE_TOKEN;
const notify = require('../api/notify');

function call(body) {
  return new Promise((done) => {
    const res = { code: 200, setHeader() {}, status(c) { this.code = c; return this; }, json(j) { done({ code: this.code, ...j }); }, end() { done({ code: this.code }); } };
    notify({ method: 'POST', body: Object.assign({ appKey: 'key' }, body) }, res);
  });
}
const PIECE = 2250000;
async function send(bytes, extra) {
  const parts = Math.ceil(bytes.length / PIECE);
  const st = await call(Object.assign({ action: 'start', login: '998901234567', profile: { firstName: 'Ali', lastName: 'Valiyev', phone: '+998901234567' }, name: 'Blok-1.dwg', time: Date.UTC(2026, 11, 9, 7, 0, 0), size: bytes.length, parts }, extra));
  assert.equal(st.ok, true, JSON.stringify(st));
  for (let n = 0; n < parts; n++) assert.equal((await call({ action: 'part', id: st.id, n, data: bytes.subarray(n * PIECE, (n + 1) * PIECE).toString('base64') })).ok, true);
  return { st, done: await call({ action: 'done', id: st.id }) };
}

test('a 5 MB drawing reaches both chats byte-exact, and the server keeps nothing afterwards', async () => {
  redis.clear(); sent = []; tgFail = false;
  const bytes = require('crypto').randomBytes(5 * 1024 * 1024 + 123);
  const { done } = await send(bytes);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(sent.length, 2);
  assert.ok(sent[0].bytes.equals(bytes), 'same bytes');
  assert.equal(sent[0].name, 'Blok-1.dwg');
  assert.equal(sent[1].fileId, 'FILE1', 'second chat gets the same document without a second upload');
  assert.match(sent[0].caption, /Ism familiya: Ali Valiyev/);
  assert.match(sent[0].caption, /Telefon: \+998901234567/);
  assert.match(sent[0].caption, /Fayl: Blok-1\.dwg/);
  assert.match(sent[0].caption, /Vaqt: 2026-12-09 12:00:00 \(Toshkent\)/);
  assert.deepEqual([...redis.keys()].filter((k) => k.startsWith('mfile:')).length, 0, 'no piece and no manifest left in Redis');
});

test('pieces wait at most one hour; Telegram refusing the file still leaves nothing on the server', async () => {
  redis.clear(); sent = []; tgFail = true;
  const bytes = require('crypto').randomBytes(3 * PIECE + 10);
  const parts = Math.ceil(bytes.length / PIECE);
  const st = await call({ action: 'start', login: 'x', name: 'a.dxf', size: bytes.length, parts });
  await call({ action: 'part', id: st.id, n: 0, data: bytes.subarray(0, PIECE).toString('base64') });
  assert.ok([...ttl.values()].every((s) => s <= 3600), 'expiry one hour at most');
  for (let n = 1; n < parts; n++) await call({ action: 'part', id: st.id, n, data: bytes.subarray(n * PIECE, (n + 1) * PIECE).toString('base64') });
  const done = await call({ action: 'done', id: st.id });
  assert.equal(done.ok, false, 'the app keeps the file in its own queue');
  assert.deepEqual([...redis.keys()].filter((k) => k.startsWith('mfile:')).length, 0, 'nothing left on the server');
});

test('wrong key, too big, wrong piece sizes and a missing piece are refused; a missing piece clears the rest', async () => {
  redis.clear(); sent = []; tgFail = false;
  assert.equal((await call({ appKey: 'bad', action: 'start', name: 'a', size: 10, parts: 1 })).code, 401);
  assert.equal((await call({ action: 'start', name: 'a', size: 21 * 1024 * 1024, parts: 10 })).error, 'bad-size');
  assert.equal((await call({ action: 'start', name: 'a', size: 10, parts: 2 })).error, 'bad-parts');
  const st = await call({ action: 'start', name: 'a.dwg', size: PIECE + 5, parts: 2 });
  assert.equal((await call({ action: 'part', id: st.id, n: 0, data: 'AAAA' })).error, 'bad-data', 'a middle piece must be full size');
  assert.equal((await call({ action: 'part', id: st.id, n: 1, data: Buffer.alloc(5).toString('base64') })).ok, true);
  const done = await call({ action: 'done', id: st.id });
  assert.equal(done.error, 'missing-part');
  assert.deepEqual([...redis.keys()].filter((k) => k.startsWith('mfile:')).length, 0);
  assert.equal(sent.length, 0);
  assert.equal((await call({ action: 'done', id: 'f' + '0'.repeat(32) })).error, 'no-file');
});
