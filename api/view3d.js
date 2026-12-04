'use strict';
// Opens a shared 3D link: GET /3d/<id>.<sig> (rewritten to ?k=) gives the viewer page — the same page as the app's
// stand-alone 3D file (lib/minar/share3d.js page()) with a loader that fetches the parts.
//   Temporary links (id «r…», user 4 Dec 2026: 10 days, no Telegram): manifest + pieces from Redis (lib/share-store);
//     GET ?r=<id>&l=<level>&n=<n>&s=<sig> gives one piece; the CDN keeps them at most until the link expires.
//   Older links (Telegram file ids): GET ?p=<id>.<sig> gives one part from Telegram (lib/tg-store), cached for good.
const store = require('../lib/tg-store');
const temp = require('../lib/share-store');
const share = require('../lib/minar/share3d.js');
const viewer = require('../lib/minar/viewer3d.js');

const split = (k) => { const s = String(k || ''), i = s.lastIndexOf('.'); return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : [s, '']; };
const forever = (res) => res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
const until = (res, ms) => { const s = Math.max(0, Math.floor((ms - Date.now()) / 1000)); res.setHeader('Cache-Control', 'public, max-age=' + Math.min(s, 3600) + ', s-maxage=' + s); };

function notFound(res, expired) {
  res.status(expired ? 410 : 404).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const t = expired
    ? ['Havolaning muddati tugagan', 'Срок действия ссылки истёк', '3D havola 10 kun ishlaydi. Yuboruvchidan Minar dasturida yangi havola so‘rang.', '3D-ссылка действует 10 дней. Попросите отправителя создать новую ссылку в Minar.']
    : ['3D topilmadi', '3D не найдено', 'Havola to‘liq nusxalanganini tekshiring.', 'Проверьте, что ссылка скопирована полностью.'];
  res.end('<!doctype html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MINAR 3D</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,Segoe UI,Arial,sans-serif;background:#1c1c1f;color:#fff;padding:20px}'
    + '.c{max-width:420px;background:#fff;color:#1c1c1f;border-radius:20px;padding:28px 24px;text-align:center}b{display:block;font-size:20px;margin-bottom:6px}p{margin:6px 0;color:#55534e}i{display:block;font-style:normal;color:#e5432a;font-weight:800;letter-spacing:4px;margin-bottom:14px}</style></head>'
    + '<body><div class="c"><i>MINΛR</i><b>' + t[0] + '</b><p>' + t[2] + '</p><hr style="border:0;border-top:1px solid #eee;margin:16px 0"><b style="font-size:17px">' + t[1] + '</b><p>' + t[3] + '</p></div></body></html>');
}

module.exports = async (req, res) => {
  const q = req.query || {};
  try {
    if (q.r) {                                   // one piece of a temporary link
      const id = String(q.r), level = String(q.l || ''), n = Number(q.n);
      if (!temp.isId(id) || !store.valid(id, String(q.s || ''))) { res.status(404).end(); return; }
      const m = await temp.manifest(id);
      const bytes = m && m.done ? await temp.piece(id, level, n) : null;
      if (!bytes) { res.status(410).setHeader('Cache-Control', 'no-store'); res.end(); return; }
      until(res, m.until);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.status(200).end(bytes);
      return;
    }
    if (q.p) {                                   // one part of an older Telegram link
      const [id, sig] = split(q.p);
      if (!store.valid(id, sig)) { res.status(404).end(); return; }
      const bytes = await store.get(id);
      forever(res);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.status(200).end(bytes);
      return;
    }
    const [id, sig] = split(q.k);
    if (!id || !store.valid(id, sig)) { notFound(res, false); return; }
    let m, levels = {};
    if (temp.isId(id)) {
      m = await temp.manifest(id);
      if (!m || !m.done) { notFound(res, true); return; }
      for (const [level, L] of Object.entries(m.levels)) {
        const parts = [];
        for (let n = 0; n < L.parts; n++) parts.push('/api/view3d?r=' + id + '&l=' + level + '&n=' + n + '&s=' + sig);
        levels[level] = { meta: L.meta, parts };
      }
    } else {
      m = JSON.parse((await store.get(id)).toString('utf8'));
      for (const [level, L] of Object.entries(m.levels)) levels[level] = { meta: L.meta, parts: L.parts.map((p) => '/api/view3d?p=' + encodeURIComponent(p + '.' + store.sign(p))) };
    }
    const loader = 'const LEVELS=' + JSON.stringify(levels) + ';async function levelBytes(n){const L=LEVELS[n];'
      + 'const bufs=await Promise.all(L.parts.map(u=>fetch(u).then(r=>{if(r.status===410)throw Error("Havolaning muddati tugagan / Срок ссылки истёк");if(!r.ok)throw Error("3D "+r.status);return r.arrayBuffer();})));'
      + 'const gz=new Uint8Array(bufs.reduce((s,b)=>s+b.byteLength,0));let at=0;for(const b of bufs){gz.set(new Uint8Array(b),at);at+=b.byteLength;}return{meta:L.meta,gz};}';
    const html = share.page({ name: m.name, lang: m.lang, text: m.text, viewerSource: viewer.factory.toString() }, loader);
    if (temp.isId(id)) until(res, m.until); else forever(res);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).end(html);
  } catch (e) {
    res.status(502).setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('3D: ' + String(e.message || e));
  }
};
