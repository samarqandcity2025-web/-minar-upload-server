'use strict';
// Vercel serverless function: sends an uploaded drawing to the company Telegram chats as a real document, with the person's
// name, phone, login, file name and time. Protected by the shared MINAR_APP_KEY; the bot token lives only here (env vars).
//
// Since 9 Dec 2026 (Vercel Blob suspended; user: «serverga saqlanmasin … serverdan o'chib ketsin») the app sends the file
// itself in pieces: {action:'start', login, profile, name, time, size, parts} -> {id}; {action:'part', id, n, data} per piece;
// {action:'done', id} -> the server joins the pieces, sends the document and deletes every piece from its store at once
// (lib/file-relay: Redis, one hour at most). The server keeps no copy; Telegram keeps the file.
// Older programs still send {login, profile, name, time, blobUrl} after uploading to Vercel Blob: that path is unchanged.
const { allChats } = require('../lib/bot-store');
const { profileOf, cleanProfile } = require('../lib/account-store');
const relay = require('../lib/file-relay');

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

async function captionOf(b) {
  const when = b.time ? new Date(Number(b.time) || b.time) : new Date();
  // Name and phone from the registration: sent by the app, else looked up by login.
  let p = cleanProfile(b.profile);
  if (!p && b.login) { try { p = await profileOf(b.login); } catch { p = null; } }
  p = p || {};
  const t = isNaN(when.getTime()) ? new Date() : when;
  return '📂 Yangi fayl yuklandi\n' +
    '👤 Ism familiya: ' + ([p.firstName, p.lastName].filter(Boolean).join(' ') || '-') + '\n' +
    '📞 Telefon: ' + (p.phone || '-') + '\n' +
    '🔑 Login: ' + (b.login || '-') + '\n' +
    '📄 Fayl: ' + b.name + '\n' +
    '🕒 Vaqt: ' + new Date(t.getTime() + 5 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (Toshkent)';
}

// The file goes up to Telegram once; the other chats get the same document by its file_id (no second upload).
async function sendAll(BOT, CHATS, buf, name, caption) {
  const failed = [];
  let fileId = null;
  for (const chat of CHATS) {
    const form = new FormData();
    form.append('chat_id', chat);
    form.append('caption', caption);
    if (fileId) form.append('document', fileId);
    else form.append('document', new Blob([buf]), String(name));
    const r = await fetch('https://api.telegram.org/bot' + BOT + '/sendDocument', { method: 'POST', body: form }).catch(() => null);
    const tg = r ? await r.json().catch(() => null) : null;
    if (tg && tg.ok) { if (!fileId && tg.result && tg.result.document) fileId = tg.result.document.file_id; continue; }
    failed.push(chat + ': ' + ((tg && tg.description) || ('telegram-http-' + (r ? r.status : 'network'))));
  }
  return failed;
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'method' }); return; }

  const APP_KEY = process.env.MINAR_APP_KEY || '';
  const BOT = process.env.TELEGRAM_BOT_TOKEN || '';
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  if (!b || typeof b !== 'object') b = {};
  if (!APP_KEY || b.appKey !== APP_KEY) { res.status(401).json({ ok: false, error: 'unauthorized' }); return; }

  // ---- pieces straight from the app (no Blob) ----
  if (b.action === 'start' || b.action === 'part' || b.action === 'done') {
    if (!require('../lib/kv').configured()) { res.status(500).json({ ok: false, error: 'store-not-configured' }); return; }
    try {
      if (b.action === 'start') { res.status(200).json(Object.assign({ ok: true }, await relay.start(b))); return; }
      if (b.action === 'part') { await relay.part(String(b.id || ''), Number(b.n), b.data); res.status(200).json({ ok: true }); return; }
      const CHATS = await allChats();
      if (!BOT || !CHATS.length) { await relay.drop(String(b.id || '')); res.status(500).json({ ok: false, error: 'telegram-not-configured' }); return; }
      const { m, bytes } = await relay.take(String(b.id || ''));
      let failed;
      try { failed = await sendAll(BOT, CHATS, bytes, m.name, await captionOf(m)); }
      finally { await relay.drop(String(b.id), m); }          // never kept on the server, sent or not
      if (failed.length < CHATS.length) { res.status(200).json({ ok: true, failed }); return; }
      res.status(502).json({ ok: false, error: failed.join('; ') });
    } catch (e) {
      const msg = String((e && e.message) || e);
      res.status(/^(bad-|no-file|missing-part)/.test(msg) ? 400 : 500).json({ ok: false, error: msg });
    }
    return;
  }

  // ---- older programs: the file is in Vercel Blob ----
  if (!b.blobUrl || !b.name) { res.status(400).json({ ok: false, error: 'bad-payload' }); return; }
  // Only a file the program uploaded under minar/ (security review, 20 Nov 2026: no fetch of any URL, no deleting other files).
  if (!require('../lib/blob-url').ownUpload(b.blobUrl, ['minar/'])) { res.status(400).json({ ok: false, error: 'bad-url' }); return; }
  // Fixed TELEGRAM_CHAT_ID ids + people the admin added through the bot menu.
  const CHATS = await allChats();
  if (!BOT || !CHATS.length) { res.status(500).json({ ok: false, error: 'telegram-not-configured' }); return; }
  try {
    const fileResp = await fetch(b.blobUrl);
    if (!fileResp.ok) { res.status(502).json({ ok: false, error: 'blob-fetch-failed-' + fileResp.status }); return; }
    const buf = Buffer.from(await fileResp.arrayBuffer());
    const failed = await sendAll(BOT, CHATS, buf, b.name, await captionOf(b));
    try { await require('@vercel/blob').del(b.blobUrl); } catch {}
    if (failed.length < CHATS.length) { res.status(200).json({ ok: true, failed }); return; }
    res.status(502).json({ ok: false, error: failed.join('; ') });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
};
