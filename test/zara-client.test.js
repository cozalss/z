import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ZaraHttpError, createZaraClient } from '../src/zara-client.js';
import { STORE, fixture, jsonResponse } from './helpers.js';

function clientWith(responder) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return responder(url, calls.length);
  };
  return { client: createZaraClient({ store: STORE, fetchImpl }), calls };
}

const PRODUCT = { slug: 'kisa-suni-kurk-kaban', seoId: '06318023' };

test('reports a removed product (410) as not listed instead of failing', async () => {
  const { client, calls } = clientWith(() => jsonResponse(410, fixture('page-gone.json')));

  assert.deepEqual(await client.fetchProductPage(PRODUCT), { listed: false, json: null });
  assert.equal(calls[0].url, 'https://www.zara.com/tr/tr/kisa-suni-kurk-kaban-p06318023.html?ajax=true');
  assert.match(calls[0].options.headers['User-Agent'], /Mozilla/);
});

test('follows the 278 ajax redirect to the canonical product address', async () => {
  const canonical = 'https://www.zara.com/tr/tr/yeni-ad-p06318023.html?ajax=true';
  const { client, calls } = clientWith((url) =>
    url === canonical ? jsonResponse(200, fixture('page-listed.json')) : jsonResponse(278, { location: canonical, body: {} }),
  );

  const result = await client.fetchProductPage(PRODUCT);

  assert.equal(result.listed, true);
  assert.equal(result.json.product.name, 'SUNİ KÜRK DETAYLI KISA KABAN');
  assert.equal(calls.length, 2);
});

test('refuses a redirect that leaves www.zara.com', async () => {
  const { client } = clientWith(() => jsonResponse(278, { location: 'https://evil.example/x?ajax=true' }));

  await assert.rejects(client.fetchProductPage(PRODUCT), /Beklenmeyen yönlendirme adresi/);
});

test('gives up on a redirect loop', async () => {
  const { client } = clientWith((url) => jsonResponse(278, { location: url }));

  await assert.rejects(client.fetchProductPage(PRODUCT), /çok fazla yönlendirme/);
});

test('fails loudly when Zara blocks the request (403)', async () => {
  const { client } = clientWith(() => jsonResponse(403, '<HTML>Access Denied</HTML>'));

  await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error instanceof ZaraHttpError && error.status === 403);
  await assert.rejects(client.searchGrid({ query: '6318/023' }), /Arama HTTP 403/);
});

test('fails when a 200 product response has an unexpected shape', async () => {
  const { client } = clientWith(() => jsonResponse(200, { viewName: 'something-new' }));

  await assert.rejects(client.fetchProductPage(PRODUCT), /beklenen biçimde değil/);
});

test('builds the search request for the Turkish store and returns the grid', async () => {
  const { client, calls } = clientWith(() => jsonResponse(200, fixture('search-ref.json')));

  const grid = await client.searchGrid({ query: '6318/023', section: 'WOMAN' });

  assert.equal(Object.keys(grid.components).length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/storefront/2/stores/11766/grids/search');
  assert.equal(url.searchParams.get('query'), '6318/023');
  assert.equal(url.searchParams.get('language'), 'tr-TR');
});

test('fails when the search response is not the expected JSON', async () => {
  const { client } = clientWith(() => jsonResponse(200, '<html>maintenance</html>'));

  await assert.rejects(client.searchGrid({ query: 'kaban' }), /beklenen biçimde değil/);
});

test('retries once on a transient server error and succeeds', async () => {
  const fetchImpl = async (_url, _options) => (calls.push(1) === 1 ? jsonResponse(503, 'busy') : jsonResponse(200, fixture('search-ref.json')));
  const calls = [];
  const client = createZaraClient({ store: STORE, fetchImpl, retryDelayMs: 0 });

  const grid = await client.searchGrid({ query: '1255/732' });

  assert.equal(calls.length, 2);
  assert.equal(Object.keys(grid.components).length, 1);
});

test('retries once on a network error, then gives up', async () => {
  let calls = 0;
  const client = createZaraClient({ store: STORE, fetchImpl: async () => { calls += 1; throw new Error('fetch failed'); }, retryDelayMs: 0 });

  await assert.rejects(client.searchGrid({ query: 'kaban' }), /fetch failed/);
  assert.equal(calls, 2);
});

test('does not retry a block (403) or a removed product (410)', async () => {
  for (const status of [403, 410]) {
    let calls = 0;
    const client = createZaraClient({ store: STORE, fetchImpl: async () => { calls += 1; return jsonResponse(status, {}); }, retryDelayMs: 0 });
    await client.fetchProductPage(PRODUCT).catch(() => {});
    assert.equal(calls, 1, `HTTP ${status}`);
  }
});

test('a 410 that is not Zara\'s own JSON answer is an error, not a delisting', async () => {
  const { client } = clientWith(() => jsonResponse(410, '<html>Access Denied</html>'));

  await assert.rejects(client.fetchProductPage(PRODUCT), /engelleme sayfası olabilir/);
});

test('a search answer whose components are null is an error', async () => {
  const { client } = clientWith(() => jsonResponse(200, { components: null }));

  await assert.rejects(client.searchGrid({ query: 'kaban' }), /components alanı yok/);
});

test('only Zara\'s own "removed" page counts as a delisting; another JSON 404 is an error', async () => {
  const { client } = clientWith(() => jsonResponse(404, { message: 'Not found' }));

  await assert.rejects(client.fetchProductPage(PRODUCT), /engelleme sayfası olabilir/);
});
