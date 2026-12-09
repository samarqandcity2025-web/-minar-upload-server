// Accounts and bot state in Redis (user, 4 Dec 2026: Vercel suspended the Blob store; «akkauntlarni ham Redis'ga ko'chir»).
// (1) Blob readable: the first read moves the old accounts into Redis and Blob is not listed again.
// (2) Blob suspended: new registrations work in Redis at once; when Blob opens again the old accounts are merged in and nobody
//     is lost (the Redis account wins for the same login). (3) The bot's recipients move the same way.
const { test } = require('node:test'), assert = require('node:assert/strict');
const crypto = require('crypto');

let blobFiles = {}, blobDown = false, blobLists = 0;
const fakeBlob = {
  list: async ({ prefix }) => { blobLists++; if (blobDown) throw Error('Vercel Blob: This store has been suspended.'); return { blobs: Object.keys(blobFiles).filter((u) => u.startsWith('https://b.test/' + prefix)).map((url) => ({ url, uploadedAt: new Date().toISOString() })) }; },
  put: async () => { throw Error('Blob put must not be used'); },
  del: async () => {},
};
const Module = require('module'), resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === '@vercel/blob' ? '@vercel/blob' : resolve.call(this, req, ...rest); };
require.cache['@vercel/blob'] = { id: '@vercel/blob', filename: '@vercel/blob', loaded: true, exports: fakeBlob };

const redis = new Map(); let now = Date.now();
Date.now = () => now;
function run([c, k, ...a]) {
  switch (c) {
    case 'SET': if (a.includes('NX') && redis.has(k)) return null; redis.set(k, String(a[0])); return 'OK';
    case 'GET': return redis.has(k) ? redis.get(k) : null;
    default: throw Error('unknown ' + c);
  }
}
global.fetch = async (url, opt) => {
  if (String(url).startsWith('https://kv.test/pipeline')) return { ok: true, json: async () => JSON.parse(opt.body).map((x) => ({ result: run(x) })) };
  if (blobFiles[url]) return { ok: true, json: async () => JSON.parse(blobFiles[url]) };
  throw Error('unexpected fetch ' + url);
};
Object.assign(process.env, { BLOB_READ_WRITE_TOKEN: 'b', KV_REST_API_URL: 'https://kv.test', KV_REST_API_TOKEN: 't', TELEGRAM_BOT_TOKEN: '1:x', MINAR_ACCOUNT_PEPPER: 'pep' });
const accounts = require('../lib/account-store'), bot = require('../lib/bot-store');

const verifier = (password, salt) => crypto.pbkdf2Sync(String(password), Buffer.from(salt, 'hex'), 100000, 32, 'sha256').toString('hex');
const sealed = (v) => crypto.createHmac('sha256', 'pep').update(String(v).toLowerCase()).digest('hex');
const oldAccount = (login, password) => { const s = crypto.randomBytes(16).toString('hex'); return { login, clientSalt: s, verifier: sealed(verifier(password, s)), profile: { firstName: login }, imported: true }; };

test('Blob readable: old accounts move to Redis on the first read, later reads do not touch Blob', async () => {
  redis.clear(); blobLists = 0; blobDown = false;
  blobFiles = { 'https://b.test/minar-accounts/state-v.json': JSON.stringify({ accounts: { ali: oldAccount('ali', 'parol-ali') } }) };
  assert.equal((await accounts.login('ali', 'parol-ali')).ok, true);
  assert.equal(blobLists, 1);
  for (let i = 0; i < 5; i++) await accounts.login('ali', 'parol-ali');
  assert.equal(blobLists, 1, 'Blob listed once, then only Redis');
  assert.equal(JSON.parse(redis.get('minar:accounts')).migrated, true);
  assert.equal((await accounts.login('ali', 'noto-g-ri')).error, 'invalid-credentials');
});

test('Blob suspended: new accounts work in Redis at once; old ones are merged in when Blob opens again', async () => {
  redis.clear(); blobLists = 0; blobDown = true;
  blobFiles = { 'https://b.test/minar-accounts/state-v.json': JSON.stringify({ accounts: { vali: oldAccount('vali', 'parol-vali'), olim: oldAccount('olim', 'eski-parol') } }) };
  const s = crypto.randomBytes(16).toString('hex');
  assert.equal((await accounts.importVerifier('yangi', s, verifier('parol-yangi', s), null, { firstName: 'Yangi' })).ok, true, 'new account while Blob is down');
  assert.equal((await accounts.login('yangi', 'parol-yangi')).ok, true);
  assert.equal((await accounts.login('vali', 'parol-vali')).error, 'no-account', 'old one not reachable yet');
  assert.equal(JSON.parse(redis.get('minar:accounts')).migrated, false);
  const s2 = crypto.randomBytes(16).toString('hex');
  assert.equal((await accounts.importVerifier('olim', s2, verifier('yangi-parol', s2))).ok, true, 'same login made again in Redis');
  const lists = blobLists;
  for (let i = 0; i < 4; i++) await accounts.login('yangi', 'parol-yangi');
  assert.equal(blobLists, lists, 'Blob is retried at most every 10 minutes');
  blobDown = false; now += 11 * 60e3;
  assert.equal((await accounts.login('vali', 'parol-vali')).ok, true, 'old account merged in');
  assert.equal((await accounts.login('yangi', 'parol-yangi')).ok, true, 'new account kept');
  assert.equal((await accounts.login('olim', 'yangi-parol')).ok, true, 'Redis wins for the same login');
  assert.equal(JSON.parse(redis.get('minar:accounts')).migrated, true);
});

test('bot recipients move to Redis; a late Blob copy joins the lists', async () => {
  redis.clear(); blobDown = true;
  blobFiles = { 'https://b.test/minar-bot/state-v.json': JSON.stringify({ recipients: [{ id: 11, name: 'Eski' }], helpers: ['7'], pending: [], seen: [], awaiting: {} }) };
  const st = await bot.load();
  st.recipients.push({ id: 22, name: 'Yangi' });
  await bot.save(st);
  blobDown = false; now += 11 * 60e3;
  const after = await bot.load();
  assert.deepEqual(after.recipients.map((r) => r.id).sort(), [11, 22]);
  assert.deepEqual(after.helpers, ['7']);
  process.env.TELEGRAM_CHAT_ID = '5';
  assert.deepEqual((await bot.allChats()).sort(), ['11', '22', '5']);
});

test('a login deleted in the admin panel is not brought back by the old Blob copy, and can be made again', async () => {
  redis.clear(); blobDown = true;
  blobFiles = { 'https://b.test/minar-accounts/state-v.json': JSON.stringify({ accounts: { sinov: oldAccount('sinov', 'p1'), kamol: oldAccount('kamol', 'p2') } }) };
  const s = crypto.randomBytes(16).toString('hex');
  assert.equal((await accounts.importVerifier('sinov', s, verifier('p1', s))).ok, true);
  // what the admin panel does (minar-license-server dropAccount): remove + mark deleted, flags kept
  const doc = JSON.parse(redis.get('minar:accounts'));
  delete doc.accounts.sinov; doc.deleted = { sinov: new Date().toISOString() };
  redis.set('minar:accounts', JSON.stringify(doc));
  assert.equal((await accounts.login('sinov', 'p1')).error, 'no-account');
  blobDown = false; now += 11 * 60e3;
  assert.equal((await accounts.login('kamol', 'p2')).ok, true, 'other old accounts are merged in');
  assert.equal((await accounts.login('sinov', 'p1')).error, 'no-account', 'the deleted one stays deleted');
  const s2 = crypto.randomBytes(16).toString('hex');
  assert.equal((await accounts.importVerifier('sinov', s2, verifier('yangi', s2))).ok, true, 'the login can be made again');
  const after = JSON.parse(redis.get('minar:accounts'));
  assert.equal(after.deleted.sinov, undefined);
  assert.equal((await accounts.login('sinov', 'yangi')).ok, true);
});
