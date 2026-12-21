const endpoint = 'https://hyat-nine.vercel.app/api/update';
const encoder = new TextEncoder();
const reply = (status, text) => new Response(text, {
  status, headers: { 'Cache-Control': 'no-store' },
});

// Compatibility mode for the existing SIM900A firmware. Never forward its URL or key.
async function legacy(request, env, send) {
  if (!['GET','POST'].includes(request.method)) return reply(405, 'ERR method');
  let params = new URL(request.url).searchParams;
  if (request.method === 'POST') {
    if (params.size || !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return reply(400, 'ERR format');
    const length = Number(request.headers.get('content-length'));
    if (!length || length > 32768) return reply(413, 'ERR size');
    params = new URLSearchParams(await request.text());
  }
  const { device, upstream } = JSON.parse(env.TX_BRIDGE);
  if (!device || !upstream || device === upstream) return reply(503, 'ERR configuration');
  const supplied = params.get('key') || '';
  let different = supplied.length ^ device.length;
  for (let i = 0; i < device.length; i++) different |= device.charCodeAt(i) ^ supplied.charCodeAt(i);
  if (different || params.get('device') !== 'TX-001') return reply(401, 'ERR auth');
  if (new Set(params.keys()).size !== params.size) return reply(400, 'ERR duplicate field');
  params.delete('key');
  // Keep the original alternating upstream/downstream numbering. Never invent a missing phase.
  const measurements = new URLSearchParams();
  for (const [name, value] of params) {
    const alias = /^(dn|d|u)([123])$/.exec(name);
    const field = alias ? 'v' + (2 * Number(alias[2]) - Number(alias[1] === 'u'))
      : name.replace(/^field([1-6])$/, 'v$1');
    if (!/^(device|v[1-6]|i[1-4]|temperature_c|temp_c|temp|evt|pwr|ialarm|csq|ts|status|field7|field8|pf|hz|freq|seq|kwh|load_pct|vthd|ithd)$/.test(field)
        || measurements.has(field)) return reply(400, 'ERR field');
    measurements.set(field, value);
  }
  params = measurements;
  if (![...params].some(([k,v]) => /^(v[1-6]|i[1-4]|temperature_c|temp_c|temp|evt|field7|status)$/.test(k) && v.trim())) {
    return reply(400, 'ERR data');
  }
  params.set('boot', '1');
  params.set('ctr', String(Date.now()));
  const body = params.toString();
  const key = await crypto.subtle.importKey('raw', encoder.encode(upstream),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  const hex = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2,'0')).join('');
  return forward(body + '&sig=' + hex, send);
}

export async function relay(request, env, send = fetch) {
  const url = new URL(request.url);
  if (url.pathname === '/health' && request.method === 'GET') return reply(200, 'HYAT relay');
  if (url.pathname !== '/api/update') return reply(404, 'ERR path');
  if (env.TX_BRIDGE) return legacy(request, env, send);
  if (!['GET', 'POST'].includes(request.method)) return reply(405, 'ERR method');
  if (!env.TX_KEY) return reply(503, 'ERR configuration');
  let raw = url.search.slice(1);
  if (request.method === 'POST') {
    if (raw) return reply(400, 'ERR mixed input');
    const length = request.headers.get('content-length');
    if (!length) return reply(411, 'ERR length');
    if (!/^\d+$/.test(length) || Number(length) > 32768) return reply(413, 'ERR size');
    raw = await request.text();
  }
  if (encoder.encode(raw).length > 32768) return reply(413, 'ERR size');
  const match = /^(.+)&sig=([a-fA-F0-9]{64})$/.exec(raw);
  if (!match) return reply(401, 'ERR signature required');
  const fields = new URLSearchParams(match[1]);
  if (fields.has('key') || fields.has('sig') || new Set(fields.keys()).size !== fields.size ||
      fields.get('device') !== (env.TX_DEVICE_ID || 'TX-001') ||
      !['boot', 'ctr'].every(k => /^\d+$/.test(fields.get(k) ?? '') && Number.isSafeInteger(Number(fields.get(k))))) {
    return reply(400, 'ERR device or counters');
  }
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TX_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const signature = Uint8Array.from(match[2].match(/../g), hex => parseInt(hex, 16));
  if (!await crypto.subtle.verify('HMAC', key, signature, encoder.encode(match[1]))) {
    return reply(401, 'ERR signature');
  }
  return forward(raw, send);
}

async function forward(raw, send) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await send(endpoint, {
      method: 'POST', body: raw, redirect: 'manual', signal: controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    if (response.status === 200 && (await response.text()).trim() === 'OK') return reply(200, 'OK');
    if (response.status === 400 && (await response.text()).trim() === 'ERR bad data') return reply(400, 'ERR bad data');
    return reply(response.status >= 400 && response.status < 500 ? response.status : 502, 'ERR upstream ' + response.status);
  } catch {
    return reply(502, controller.signal.aborted ? 'ERR timeout' : 'ERR connection');
  } finally {
    clearTimeout(timer);
  }
}

export default { fetch: (request, env) => relay(request, env) };
