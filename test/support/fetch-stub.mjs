// Preloaded with `node --import` by run.test.js: replaces fetch with a fake Zara and a fake Telegram,
// so the real entry point can be run end to end without touching the network.
//   STUB_ZARA=down        Zara answers 503 to everything (otherwise: product removed, empty search)
//   STUB_TELEGRAM=blocked Telegram rejects every message (otherwise: accepted)
//   STUB_LOG=<path>       every Telegram request body is appended here, one JSON per line

import { appendFileSync, readFileSync } from 'node:fs';

const GONE_PAGE = readFileSync(new URL('../fixtures/page-gone.json', import.meta.url), 'utf8');

const answer = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith('https://api.telegram.org/')) {
    appendFileSync(process.env.STUB_LOG, `${init.body}\n`, 'utf8');
    return process.env.STUB_TELEGRAM === 'blocked'
      ? answer(403, { ok: false, description: 'Forbidden: bot was blocked by the user' })
      : answer(200, { ok: true, result: {} });
  }
  if (url.startsWith('https://www.zara.com/')) {
    if (process.env.STUB_ZARA === 'down') return answer(503, 'unavailable');
    return url.includes('/grids/search') ? answer(200, { components: {} }) : answer(410, GONE_PAGE);
  }
  throw new Error(`Beklenmeyen istek: ${url}`);
};
