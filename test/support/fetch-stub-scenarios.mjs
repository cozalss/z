// Preloaded with `node --import` by scenarios-runtime.test.js: a scriptable fake network, so the real
// entry points (src/run.js, src/telegram-setup.js) run end to end without touching the network.
//   SCN_PLAN  JSON, every key optional:
//     zara:        "gone" (product removed, empty search) | "blocked" (403 to everything) | "hit" (on sale at 590 TL, with a photo)
//     telegram:    "ok" | "blocked" (403 to every method) | { <method>: { status, body } } (other methods: ok)
//     photo:       "ok" | "forbidden" (Zara's CDN answers 403)
//     healthcheck: "ok" | "unreachable" (network error)
//   SCN_LOG   every request is appended here as one JSON line: { service, method, url, body }

import { appendFileSync } from 'node:fs';

const PLAN = { zara: 'gone', telegram: 'ok', photo: 'ok', healthcheck: 'ok', ...JSON.parse(process.env.SCN_PLAN || '{}') };

const GONE_PAGE = { viewName: 'catalog/search-products', searchTerm: 'kaban' };
const HIT_PHOTO_URL ='https://static.zara.net/assets/public/aa/06318023700-e1/06318023700-e1.jpg?ts=1&w={width}';
const HIT_PAGE = {
  viewName: 'catalog/product-detail/product-detail',
  product: {
    id: 1,
    name: 'SUNİ KÜRKLÜ KISA KABAN',
    seo: { keyword: 'kisa-suni-kurk-kaban', seoProductId: '06318023' },
    detail: {
      displayReference: '6318/023',
      colors: [
        {
          id: '700',
          productId: 2,
          name: 'Kahverengi',
          reference: 'C06318023700000-I2026',
          price: 59000,
          oldPrice: 369000,
          xmedia: [{ type: 'image', name: '06318023700-e1', url: HIT_PHOTO_URL }],
          sizes: [{ name: 'XL', availability: 'in_stock', price: 59000 }],
        },
      ],
    },
  },
};
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
const TELEGRAM_DEFAULTS = {
  getMe: { status: 200, body: { ok: true, result: { id: 1, is_bot: true, username: 'zara_takip_bot' } } },
  getUpdates: { status: 200, body: { ok: true, result: [] } },
};
const TELEGRAM_OK = { status: 200, body: { ok: true, result: {} } };
const TELEGRAM_BLOCKED = { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } };

const answer = (status, body, type = 'application/json') =>
  new Response(typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });

function describeBody(body) {
  if (body instanceof FormData) {
    return Object.fromEntries([...body.entries()].map(([name, value]) => [name, typeof value === 'string' ? value : { bytes: value.size, type: value.type }]));
  }
  if (typeof body !== 'string') return body === undefined || body === null ? null : String(body);
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function serviceOf(url) {
  const host = new URL(url).hostname;
  if (host === 'api.telegram.org') return 'telegram';
  if (host === 'www.zara.com') return 'zara';
  if (host === 'static.zara.net') return 'photo';
  if (host === 'hc-ping.com') return 'healthcheck';
  return null;
}

function telegramAnswer(method) {
  if (PLAN.telegram === 'blocked') return TELEGRAM_BLOCKED;
  const planned = typeof PLAN.telegram === 'object' ? PLAN.telegram[method] : undefined;
  return planned ?? TELEGRAM_DEFAULTS[method] ?? TELEGRAM_OK;
}

function zaraAnswer(url) {
  if (PLAN.zara === 'blocked') return answer(403, 'Access Denied', 'text/html');
  if (url.includes('/grids/search')) return answer(200, { components: {} });
  return PLAN.zara === 'hit' ? answer(200, HIT_PAGE) : answer(410, GONE_PAGE);
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const service = serviceOf(url);
  if (service === null) throw new Error(`Beklenmeyen istek: ${new URL(url).hostname}`);
  const method = service === 'telegram' ? new URL(url).pathname.split('/').pop() : null;
  if (process.env.SCN_LOG) appendFileSync(process.env.SCN_LOG, `${JSON.stringify({ service, method, url, body: describeBody(init.body) })}\n`, 'utf8');

  if (service === 'telegram') {
    const { status, body } = telegramAnswer(method);
    return answer(status, body);
  }
  if (service === 'zara') return zaraAnswer(url);
  if (service === 'photo') return PLAN.photo === 'forbidden' ? answer(403, 'Forbidden', 'text/html') : answer(200, JPEG_BYTES, 'image/jpeg');
  if (PLAN.healthcheck === 'unreachable') throw new TypeError('fetch failed');
  return answer(200, 'OK', 'text/plain');
};
