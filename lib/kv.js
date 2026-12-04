'use strict';
// Upstash Redis over its REST API (no package). The admin control is polled by every running app once a
// minute; Vercel Blob allows only 2 000 list/put operations a month on Hobby, so control state lives here.
// Env (added by the Vercel Marketplace «Upstash for Redis» integration): KV_REST_API_URL + KV_REST_API_TOKEN,
// or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN.
function conf() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url || !token) throw new Error('kv-not-configured');
  return { url: url.replace(/\/+$/, ''), token };
}

// Several commands in one HTTP request; returns their results in order.
async function pipe(commands) {
  const { url, token } = conf();
  const r = await fetch(url + '/pipeline', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands), cache: 'no-store',
  });
  if (!r.ok) throw new Error('kv-http-' + r.status);
  const out = await r.json();
  return out.map((x) => { if (x && x.error) throw new Error('kv-' + x.error); return x ? x.result : null; });
}
const cmd = async (...args) => (await pipe([args]))[0];

module.exports = { pipe, cmd, configured: () => { try { conf(); return true; } catch { return false; } } };
