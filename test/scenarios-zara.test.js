// Scenario tests for everything Zara can send back, and how it is read: the HTTP transport, 278
// redirects, "gone" answers, product pages, search grids, pagination, merging the two copies, photos.
// The intended behaviour: never miss a real "buyable at or below target" or "back on sale" signal,
// never raise a false one, never loop or hang, and turn an unreadable or suspicious answer into a
// reported error instead of a silent "not listed".

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { collectOffers } from '../src/collect.js';
import { matchesWatch, sizesAtTarget } from '../src/evaluate.js';
import { isBuyable, parseProductPage, parseSearchGrid } from '../src/parse.js';
import { ZaraHttpError, createZaraClient } from '../src/zara-client.js';
import { STORE, fixture, jsonResponse } from './helpers.js';

const WATCH = Object.freeze({
  id: 'hedef',
  type: 'product',
  label: 'Hedef kaban',
  seoId: '01255732',
  ref: '1255/732',
  slug: 'suni-kurk-kombine-kisa-kaban',
  section: 'WOMAN',
  colorIncludesAny: ['kahve'],
  colorIds: ['700'],
  nameIncludesAll: [],
  nameExcludes: [],
  sizes: [],
  targetPrice: 800,
});
const SEARCH_WATCH = Object.freeze({ id: 'benzer', type: 'search', label: 'Benzer kaban', queries: ['kaban'], section: 'WOMAN', targetPrice: 2000 });
const PRODUCT = Object.freeze({ slug: WATCH.slug, seoId: WATCH.seoId });
const GONE_JSON = fixture('page-gone.json');
const BASE_PAGE = fixture('page-listed.json');
const BASE_CARD = Object.values(fixture('search-ref.json').components)[0];
const SIZES_WITHOUT_PRICE = BASE_PAGE.product.detail.colors[0].sizes.map(({ price, ...size }) => size);
const MAX_CLOCK_TURNS = 500;

/** A real client on a scripted fetch: `answer(url, callNumber, init)` returns the response. Every call is recorded. */
function scriptedClient(answer, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return answer(url, calls.length, init);
  };
  return { calls, client: createZaraClient({ store: STORE, fetchImpl, retryDelayMs: 0, ...options }) };
}

/** One scripted Zara with its own answers for the product page and for the search. */
function scriptedZara({ page, search = () => jsonResponse(200, { components: {} }) }) {
  return scriptedClient((url, n) => (url.includes('/grids/search') ? search(new URL(url).searchParams, n) : page(url, n)));
}

/** A stand-in client at the collector's boundary (already parsed JSON, no HTTP). */
function fakeClient({ page = async () => ({ listed: false, json: null }), search = async () => ({ components: {} }) } = {}) {
  const searches = [];
  const searchGrid = (input) => (searches.push(input), search(input));
  return { searches, searchGrid, fetchProductPage: (input) => page(input) };
}

const listedPage = (json) => async () => ({ listed: true, json });
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The fixture product page in the given colours. Each colour: id, name, kurus, availability, sizes, or raw fields. */
function pageWith(colours) {
  const page = structuredClone(BASE_PAGE);
  const template = page.product.detail.colors[0];
  page.product.detail.colors = colours.map(({ id = '700', name = 'Kahverengi', kurus = 629000, availability, sizes, ...raw }) => ({
    ...structuredClone(template), id, name, price: kurus,
    sizes: sizes ?? template.sizes.map((size) => ({ ...size, price: kurus, ...(availability ? { availability } : {}) })),
    ...raw,
  }));
  return page;
}

/** The fixture search card at a price (kuruş), in a colour and stock of choice, with raw fields on top. */
function card({ kurus = 629000, colour = { id: '700', name: 'Kahverengi' }, availability, ...raw } = {}) {
  const component = structuredClone(BASE_CARD);
  component.pricing.price.current.value = kurus;
  component.color = colour;
  for (const size of component.sizes) {
    size.pricing.price.current.value = kurus;
    if (availability) size.availability = availability;
  }
  return { ...component, ...raw };
}

const gridOf = (...cards) => ({ components: Object.fromEntries(cards.map((component, index) => [`c${index + 1}`, component])) });

/** A readable card of some other product (never the watched reference). */
function otherProductCard(index) {
  const component = card({ kurus: 199000, colour: { id: '800', name: 'Siyah' } });
  const seoProductId = String(50_000_000 + index);
  return {
    ...component,
    identifier: { ...component.identifier, id: `x${index}`, displayReference: `${5000 + index}/001`, reference: `C${seoProductId}800000-I2026` },
    seo: { ...component.seo, seoProductId, keyword: `baska-urun-${index}` },
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Runs `work` on a fake clock, firing each pending timer at once, so the collector's polite gaps cost no time. */
async function withInstantGaps(t, work) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const running = work();
  running.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; !settled; turn += 1) {
    assert.ok(turn < MAX_CLOCK_TURNS, 'the collector never finished: it loops or hangs');
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.runAll();
  }
  return running;
}

const sizeSummary = (offer) => offer.sizes.map((size) => `${size.name}:${size.availability}@${size.price}`);

/**
 * A problem must be reported: as an error for the whole watch, or, when the other signal still
 * works, as a warning of a partial check. Either way it is never silent.
 */
async function assertReported(promise, pattern, label) {
  const result = await promise.then((value) => ({ value }), (error) => ({ error }));
  const text = result.error ? result.error.message : result.value.warnings.join(' | ');
  assert.match(text, pattern, label);
  return result;
}

describe('Zara transport: a broken HTTP answer is an error, never "not listed"', () => {
  test('a product page answered with HTML, an empty, truncated or non-object body is an error', async () => {
    const bodies = ['<!DOCTYPE html><html><body>Bakımdayız</body></html>', '', '   ', '{"viewName":"catalog/product-detail/product-detail","product":{"name":"SUN',
      'null', '42', '"product"', '[]', 'true', '{}', '{"product":null}', '{"product":false}'];
    for (const body of bodies) {
      const { client, calls } = scriptedClient(() => jsonResponse(200, body));

      await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error instanceof ZaraHttpError && error.status === 200 && /beklenen biçimde değil/.test(error.message), JSON.stringify(body));
      assert.equal(calls.length, 1, `a 200 is not retried: ${JSON.stringify(body)}`);
    }
  });

  test('a search answered with HTML, an empty, truncated or componentless body is an error', async () => {
    const bodies = ['<html>maintenance</html>', '', '{"components":{"1":', 'null', '[]', '"components"', '7', '{}', '{"components":"x"}', '{"components":5}', '{"components":true}'];
    for (const body of bodies) {
      const { client } = scriptedClient(() => jsonResponse(200, body));

      await assert.rejects(client.searchGrid({ query: '1255/732' }), /components alanı yok/, JSON.stringify(body));
    }
  });

  test('a block (403) is not retried; a rate limit (429) or server error (5xx) is retried exactly once, then reported with its status', async () => {
    const cases = [[403, 1], [429, 2], [500, 2], [502, 2], [503, 2], [504, 2]];
    for (const [status, attempts] of cases) {
      for (const [label, call] of [['page', (client) => client.fetchProductPage(PRODUCT)], ['search', (client) => client.searchGrid({ query: '1255/732' })]]) {
        const { client, calls } = scriptedClient(() => jsonResponse(status, '<html>hata</html>'));

        await assert.rejects(call(client), (error) => error instanceof ZaraHttpError && error.status === status, `${label} HTTP ${status}`);
        assert.equal(calls.length, attempts, `${label} HTTP ${status}`);
      }
    }
  });

  test('a plain HTTP redirect (30x) is never followed and never read as a delisting', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { client, calls } = scriptedClient(() => jsonResponse(status, ''));

      await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error instanceof ZaraHttpError && error.status === status);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.redirect, 'manual');
    }
  });

  test('a connection reset is retried once, then reported with its cause intact', async () => {
    const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    const { client, calls } = scriptedClient(() => { throw reset(); });

    await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error.cause?.code === 'ECONNRESET');
    assert.equal(calls.length, 2);
  });

  test('one dropped connection, one 429, or a body that breaks off mid-read is healed by the single retry', async () => {
    const brokenBody = { status: 200, ok: true, text: async () => { throw new TypeError('terminated'); } };
    const firstAnswers = [() => { throw new TypeError('fetch failed'); }, () => jsonResponse(429, 'slow down'), () => brokenBody];
    for (const first of firstAnswers) {
      const { client, calls } = scriptedClient((_url, n) => (n === 1 ? first() : jsonResponse(200, BASE_PAGE)));

      const result = await client.fetchProductPage(PRODUCT);

      assert.equal(result.listed, true);
      assert.equal(calls.length, 2);
    }
  });

  test('a Zara that never answers is cut off by the timeout and retried once, so a run can never hang', async () => {
    const neverAnswers = (_url, _n, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    for (const call of [(client) => client.fetchProductPage(PRODUCT), (client) => client.searchGrid({ query: 'kaban' })]) {
      const { client, calls } = scriptedClient(neverAnswers, { timeoutMs: 5 });

      await assert.rejects(call(client), (error) => error.name === 'TimeoutError');
      assert.equal(calls.length, 2);
      assert.ok(calls.every(({ init }) => init.signal instanceof AbortSignal));
    }
  });

  test('concurrent requests answered out of order each get their own answer', async () => {
    const { client } = scriptedClient(async (url) => {
      const seoId = /-p(\d+)\.html/.exec(url)[1];
      await delay(Number(seoId.at(-1)));
      const page = structuredClone(BASE_PAGE);
      page.product.seo.seoProductId = seoId;
      return jsonResponse(200, page);
    });
    const ids = ['01255735', '01255731', '01255734', '01255732', '01255733'];

    const results = await Promise.all(ids.map((seoId) => client.fetchProductPage({ slug: 'kaban', seoId })));

    assert.deepEqual(results.map((result) => result.json.product.seo.seoProductId), ids);
  });

  test('Turkish characters in a slug or a query reach www.zara.com intact', async () => {
    const { client, calls } = scriptedClient((url) => (url.includes('/grids/search') ? jsonResponse(200, { components: {} }) : jsonResponse(200, BASE_PAGE)));
    const query = 'SUNİ KÜRK ÇİFT YÖNLÜ kısa ğ ş ü ö 1255/732';

    await client.fetchProductPage({ slug: 'kısa-şık-ğüöç-İı-kaban', seoId: '01255732' });
    await client.searchGrid({ query });

    const pageUrl = new URL(calls[0].url);
    assert.equal(pageUrl.hostname, 'www.zara.com');
    assert.equal(decodeURIComponent(pageUrl.pathname), '/tr/tr/kısa-şık-ğüöç-İı-kaban-p01255732.html');
    assert.equal(new URL(calls[1].url).searchParams.get('query'), query);
  });
});

describe('Zara ajax redirects (278)', () => {
  const chainOf = (hops) => scriptedClient((url) => {
    const hop = Number(new URL(url).searchParams.get('hop') ?? 0);
    return hop < hops
      ? jsonResponse(278, { location: `https://www.zara.com/tr/tr/yeni-ad-p01255732.html?ajax=true&hop=${hop + 1}` })
      : jsonResponse(200, BASE_PAGE);
  });

  test('a chain of three 278 hops is followed to the product; a fourth hop is an error, so a chain is never endless', async () => {
    const three = chainOf(3);
    assert.equal((await three.client.fetchProductPage(PRODUCT)).listed, true);
    assert.equal(three.calls.length, 4);

    const four = chainOf(4);
    await assert.rejects(four.client.fetchProductPage(PRODUCT), /çok fazla yönlendirme/);
    assert.equal(four.calls.length, 4, 'bounded number of requests');
  });

  test('a 278 that leaves https://www.zara.com is refused before anything is fetched there', async () => {
    const locations = ['https://evil.example/tr/tr/x-p01255732.html?ajax=true', 'http://www.zara.com/tr/tr/x-p01255732.html?ajax=true',
      'https://www.zara.com.evil.example/x', 'https://www.zara.com@evil.example/x', 'https://zara.com/tr/tr/x', 'https://static.zara.net/x',
      'javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:application/json,{"product":{}}'];
    for (const location of locations) {
      const { client, calls } = scriptedClient(() => jsonResponse(278, { location }));

      await assert.rejects(client.fetchProductPage(PRODUCT), /Beklenmeyen yönlendirme adresi/, location);
      assert.equal(calls.length, 1, `nothing fetched from ${location}`);
    }
  });

  test('a 278 without a usable location is an error, never a delisting', async () => {
    for (const body of [{}, { location: '' }, { location: null }, '<html>moved</html>', '']) {
      const { client } = scriptedClient(() => jsonResponse(278, body));

      await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error instanceof ZaraHttpError && error.status === 278, JSON.stringify(body));
    }
  });

  test('a 278 with a garbage location fails without ever leaving www.zara.com', async () => {
    for (const location of [42, { href: 'https://evil.example' }, 'not a url', '//evil.example/x']) {
      const { client, calls } = scriptedClient(() => jsonResponse(278, { location }));

      await assert.rejects(client.fetchProductPage(PRODUCT), undefined, JSON.stringify(location));
      assert.ok(calls.every(({ url }) => new URL(url).hostname === 'www.zara.com'), JSON.stringify(location));
    }
  });

  test('a 278 that leads to Zara\'s "removed" answer is a delisting', async () => {
    const { client } = scriptedClient((_url, n) => (n === 1 ? jsonResponse(278, { location: 'https://www.zara.com/tr/tr/yeni-ad-p01255732.html?ajax=true' }) : jsonResponse(410, GONE_JSON)));

    assert.deepEqual(await client.fetchProductPage(PRODUCT), { listed: false, json: null });
  });

  test('a server hiccup in the middle of a redirect chain is retried and the chain completes', async () => {
    const answers = [jsonResponse(278, { location: 'https://www.zara.com/tr/tr/yeni-ad-p01255732.html?ajax=true' }), jsonResponse(503, 'busy'), jsonResponse(200, BASE_PAGE)];
    const { client, calls } = scriptedClient((_url, n) => answers[n - 1]);

    assert.equal((await client.fetchProductPage(PRODUCT)).listed, true);
    assert.equal(calls.length, 3);
  });

  test('a 278 to a different product is reported, and the reference search still finds the watched coat', async () => {
    const other = structuredClone(BASE_PAGE);
    other.product.seo.seoProductId = '09999999';
    other.product.detail.displayReference = '9999/999';
    const { client } = scriptedZara({
      page: (url) => (url.includes('baska-urun') ? jsonResponse(200, other) : jsonResponse(278, { location: 'https://www.zara.com/tr/tr/baska-urun-p09999999.html?ajax=true' })),
      search: () => jsonResponse(200, gridOf(card({ kurus: 59000 }))),
    });

    const { offers, warnings } = await collectOffers(WATCH, client, STORE);

    assert.deepEqual(offers.map((offer) => offer.key), ['01255732:700']);
    assert.match(warnings[0], /başka bir ürünü gösteriyor/);
  });

  test('a relative 278 location is followed on www.zara.com', async () => {
    const { client, calls } = scriptedClient((url) => (url.includes('yeni-ad') ? jsonResponse(200, BASE_PAGE) : jsonResponse(278, { location: '/tr/tr/yeni-ad-p01255732.html?ajax=true' })));

    const result = await client.fetchProductPage(PRODUCT);

    assert.equal(result.listed, true);
    assert.equal(calls[1].url, 'https://www.zara.com/tr/tr/yeni-ad-p01255732.html?ajax=true');
  });
});

describe('Zara "gone" answers (404/410)', () => {
  test('a 404 or 410 carrying Zara\'s own storefront JSON is a delisting, asked only once', async () => {
    for (const status of [404, 410]) {
      const { client, calls } = scriptedClient(() => jsonResponse(status, GONE_JSON));

      assert.deepEqual(await client.fetchProductPage(PRODUCT), { listed: false, json: null }, `HTTP ${status}`);
      assert.equal(calls.length, 1);
    }
  });

  test('a 404 or 410 that is not Zara\'s storefront JSON (block page, empty, truncated, other JSON) is an error', async () => {
    const bodies = ['<html>Access Denied</html>', '', '{"viewName":', 'null', '[]', '"catalog"', '{"viewName":7}', '{"viewName":null}', '{"error":"gone"}'];
    for (const status of [404, 410]) {
      for (const body of bodies) {
        const { client } = scriptedClient(() => jsonResponse(status, body));

        await assert.rejects(client.fetchProductPage(PRODUCT), (error) => error.status === status && /engelleme sayfası olabilir/.test(error.message), `${status} ${body}`);
      }
    }
  });

  test('a block page served as 410 next to an empty search is a reported partial check, not "not listed"', async () => {
    const { client } = scriptedZara({ page: () => jsonResponse(410, '<html>Access Denied</html>') });

    const { value } = await assertReported(collectOffers(WATCH, client, STORE), /engelleme sayfası/);

    assert.equal(value.warnings.length > 0, true, 'a warning marks the check incomplete, so no delisting is read from it');
  });

  test('the page says "removed" but the search shows the coat (its price only in pricing.price.value): the coat is on sale', async () => {
    const onSale = card({ availability: undefined });
    onSale.pricing = { price: { value: 59000 } };
    for (const size of onSale.sizes) size.pricing = { price: { value: 59000 } };
    const { client } = scriptedZara({ page: () => jsonResponse(410, GONE_JSON), search: () => jsonResponse(200, gridOf(onSale)) });

    const { offers, warnings } = await collectOffers(WATCH, client, STORE);

    assert.deepEqual(warnings, []);
    assert.equal(offers.length, 1);
    assert.equal(offers[0].price, 590);
    assert.deepEqual(sizesAtTarget(offers[0], WATCH), ['M', 'L', 'XL']);
  });
});

describe('product page content', () => {
  test('a listed answer whose product or colours cannot be read, or that shows another product, is reported', async () => {
    const answers = [
      { product: { seo: { seoProductId: '01255732' } } },
      { product: { seo: { seoProductId: '01255732' }, detail: { colors: null } } },
      { product: { seo: { seoProductId: '01255732' }, detail: { colors: {} } } },
      { product: { seo: { seoProductId: '01255732' }, detail: { colors: 'renkler' } } },
      { product: {} },
      { product: 'kaban' },
      { ...BASE_PAGE, product: { ...BASE_PAGE.product, seo: { ...BASE_PAGE.product.seo, seoProductId: '09999999' } } },
      { ...BASE_PAGE, product: { ...BASE_PAGE.product, seo: { ...BASE_PAGE.product.seo, seoProductId: '101255732' } } },
      pageWith([{ price: -59000, sizes: SIZES_WITHOUT_PRICE }]),
    ];
    for (const json of answers) {
      await assertReported(collectOffers(WATCH, fakeClient({ page: listedPage(json) }), STORE), /okunamadı|başka bir ürünü/, JSON.stringify(json).slice(0, 120));
    }
  });

  test('a colour Zara lists without sizes is still on offer, and its sale still counts', () => {
    for (const sizes of [[], undefined]) {
      const page = pageWith([{ kurus: 59000 }]);
      page.product.detail.colors[0].sizes = sizes;

      const [offer] = parseProductPage(page, STORE);

      assert.equal(offer.price, 590);
      assert.deepEqual(offer.sizes, []);
      assert.ok(sizesAtTarget(offer, WATCH).length > 0, 'a sale with unknown sizes is not missed');
    }
  });

  test('availability is read case-insensitively; only sold out, coming soon and back soon cannot be bought', () => {
    const values = [['IN_STOCK', true], ['in_stock', true], ['low_on_stock', true], ['LOW_ON_STOCK', true], ['Coming_Soon', false], ['coming_soon', false],
      ['back_soon', false], ['BACK_SOON', false], ['out_of_stock', false], ['OUT_OF_STOCK', false], [undefined, true], [null, true], ['brand_new_state', true]];
    const page = pageWith([{ kurus: 59000, sizes: values.map(([availability], index) => ({ name: `B${index}`, availability, price: 59000 })) }]);

    const [offer] = parseProductPage(page, STORE);

    assert.deepEqual(offer.sizes.map((size) => size.availability), values.map(([value]) => value ?? 'unknown'));
    assert.deepEqual(offer.sizes.map((size) => isBuyable(size.availability)), values.map(([, buyable]) => buyable));
    assert.deepEqual(sizesAtTarget(offer, WATCH), values.flatMap(([, buyable], index) => (buyable ? [`B${index}`] : [])));
  });

  test('a colour price that is zero, negative, missing, malformed or not a number is no price, never a bargain', () => {
    const cases = [[0, null], [-59000, null], [null, null], [undefined, null], ['59000', 590], [' 59000 ', 590], ['590,00', null], ['abc', null], ['', null],
      [59050, 590.5], [Number.NaN, null], [Number.POSITIVE_INFINITY, null], [true, null], [{ amount: 59000 }, null], [[59000], null]];
    for (const [price, expected] of cases) {
      const offers = parseProductPage(pageWith([{ price, sizes: SIZES_WITHOUT_PRICE }]), STORE);

      if (expected === null) {
        assert.deepEqual(offers, [], `price ${JSON.stringify(price)} is dropped`);
      } else {
        assert.equal(offers[0].price, expected, `price ${JSON.stringify(price)}`);
        assert.ok(offers[0].sizes.every((size) => size.price === expected));
      }
    }
  });

  test('sizes priced apart from the colour keep their own price; a broken size price falls back to the colour price', () => {
    const sizes = [
      { name: 'XS', availability: 'in_stock' },
      { name: 'M', availability: 'in_stock', price: -5 },
      { name: 'L', availability: 'in_stock', price: 70000 },
      { name: 'XL', availability: 'in_stock', price: 0 },
      { name: 'XXL', availability: 'in_stock', price: 'yok' },
    ];

    const [offer] = parseProductPage(pageWith([{ kurus: 90000, sizes }]), STORE);

    assert.equal(offer.price, 900);
    assert.deepEqual(offer.sizes.map((size) => size.price), [900, 900, 700, 900, 900]);
    assert.deepEqual(sizesAtTarget(offer, WATCH), ['L'], 'only the size really priced at 700 TL is a hit');

    const [unpricedColour] = parseProductPage(pageWith([{ price: undefined, sizes: [{ name: 'M', price: 90000 }, { name: 'L', price: 70000 }] }]), STORE);
    assert.equal(unpricedColour.price, 700, 'the lowest size price stands in for a missing colour price');
  });

  test('the old price is read when present and valid, and is otherwise null', () => {
    const cases = [[undefined, null], [0, null], [-1, null], [null, null], ['289000', 2890], [289000, 2890]];
    for (const [oldPrice, expected] of cases) {
      const [offer] = parseProductPage(pageWith([{ kurus: 169000, oldPrice }]), STORE);

      assert.equal(offer.oldPrice, expected, `oldPrice ${JSON.stringify(oldPrice)}`);
    }
  });

  test('Turkish names, colours and keywords (İ ı ş ğ ü ö ç) are kept verbatim and give a working Zara link', () => {
    const page = pageWith([{ name: 'KOYU KAHVERENGİ', kurus: 59000 }]);
    page.product.name = 'SUNİ KÜRKLÜ ÇİFT YÖNLÜ KISA KABAN';
    page.product.seo.keyword = 'kısa-şık-ğüöç-İı';

    const [offer] = parseProductPage(page, STORE);

    assert.equal(offer.name, 'SUNİ KÜRKLÜ ÇİFT YÖNLÜ KISA KABAN');
    assert.equal(offer.color, 'KOYU KAHVERENGİ');
    const url = new URL(offer.url);
    assert.equal(url.hostname, 'www.zara.com');
    assert.equal(decodeURIComponent(url.pathname), '/tr/tr/kısa-şık-ğüöç-İı-p01255732.html');
    assert.ok(matchesWatch(offer, { ...WATCH, colorIds: [] }), '"kahve" is found in "KOYU KAHVERENGİ"');
  });

  test('a product id sent as a number, or without its leading zero, is still the watched product and merges with its search card', async () => {
    const page = pageWith([{ kurus: 59000 }]);
    page.product.seo.seoProductId = 1255732;
    const search = gridOf(card({ kurus: 59000, colour: { id: 700, name: 'Kahverengi' }, seo: { ...BASE_CARD.seo, seoProductId: '1255732' } }));

    const { offers, warnings } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => search }), STORE);

    assert.deepEqual(warnings, []);
    assert.deepEqual(offers.map((offer) => offer.key), ['01255732:700'], 'one coat, one offer');
  });

  test('a page that lost its display reference is still recognised as the watched coat, or reported', async () => {
    const page = pageWith([{ kurus: 59000, availability: 'in_stock' }]);
    delete page.product.detail.displayReference;

    const result = await outcome(collectOffers(WATCH, fakeClient({ page: listedPage(page) }), STORE));

    assert.ok(result.error || result.value.offers.some((offer) => matchesWatch(offer, WATCH)), 'the coat on the watched page must not vanish silently');
  });

  test('an unreadable wanted colour next to a readable other colour is reported, not silently dropped', async () => {
    const page = pageWith([
      { id: '800', name: 'Siyah', kurus: 369000 },
      { id: '700', name: 'Kahverengi', price: { amount: 590 }, sizes: SIZES_WITHOUT_PRICE.map((size) => ({ ...size, price: { amount: 590 } })) },
    ]);

    const result = await outcome(collectOffers(WATCH, fakeClient({ page: listedPage(page) }), STORE));

    assert.ok(result.error || result.value.warnings.length > 0 || result.value.offers.some((offer) => offer.colorId === '700'));
  });

  test('colours without an id stay separate offers, so a cheap colour is never reported as the wanted one', async () => {
    const page = pageWith([{ name: 'Kahverengi', kurus: 369000, availability: 'out_of_stock' }, { name: 'Siyah', kurus: 59000, availability: 'in_stock' }]);
    for (const colour of page.product.detail.colors) delete colour.id;

    const { offers } = await collectOffers(WATCH, fakeClient({ page: listedPage(page) }), STORE);

    assert.equal(offers.length, 2);
    const brown = offers.filter((offer) => matchesWatch(offer, WATCH));
    assert.deepEqual(brown.flatMap((offer) => sizesAtTarget(offer, WATCH)), [], 'the sold-out brown coat is not "buyable at 590 TL"');
  });

  test('one null colour or size entry does not blind the whole answer', () => {
    const nullColour = pageWith([{ kurus: 59000 }]);
    nullColour.product.detail.colors.unshift(null);
    assert.equal(parseProductPage(nullColour, STORE).length, 1);

    const nullSize = pageWith([{ kurus: 59000 }]);
    nullSize.product.detail.colors[0].sizes.unshift(null);
    assert.equal(parseProductPage(nullSize, STORE)[0].sizes.filter((size) => size.name !== '').length, 6);

    const nullCardSize = card({ kurus: 59000 });
    nullCardSize.sizes.unshift(null);
    assert.equal(parseSearchGrid(gridOf(nullCardSize), STORE)[0].sizes.filter((size) => size.name !== '').length, 6);
  });
});

describe('search grid content', () => {
  test('components sent as an array are read like an object, and the coat is found', async () => {
    const { client } = scriptedZara({ page: () => jsonResponse(410, GONE_JSON), search: () => jsonResponse(200, { components: [card({ kurus: 59000 })] }) });

    const { offers, warnings } = await collectOffers(WATCH, client, STORE);

    assert.deepEqual(warnings, []);
    assert.deepEqual(offers.map((offer) => `${offer.key}@${offer.price}`), ['01255732:700@590']);
  });

  test('the same card twice in one answer is one offer, not a contradiction', async () => {
    const twice = { components: { a: card({ kurus: 59000 }), b: card({ kurus: 59000 }) } };

    const { offers, warnings } = await collectOffers(WATCH, fakeClient({ search: async () => twice }), STORE);

    assert.deepEqual(warnings, []);
    assert.equal(offers.length, 1);
    assert.deepEqual(sizesAtTarget(offers[0], WATCH), ['M', 'L', 'XL']);
  });

  test('a watched card missing its seo, or a grid of cards missing their reference, is reported', async () => {
    const { seo, ...noSeo } = card({ kurus: 59000 });
    const noReference = card({ kurus: 59000 });
    noReference.identifier = { ...noReference.identifier, displayReference: undefined };
    const cases = [[gridOf(noSeo, otherProductCard(1)), /kartı okunamadı/], [gridOf(noReference), /hiçbiri okunamadı/]];
    for (const [grid, message] of cases) {
      await assertReported(collectOffers(WATCH, fakeClient({ search: async () => grid }), STORE), message);
    }
  });

  test('cards of the watched reference in other colours stay separate offers, and only the wanted one matches', async () => {
    const grid = gridOf(card({ colour: { id: '800', name: 'Siyah' } }), card({ colour: { id: '700', name: 'Kahverengi' } }), card({ colour: { id: '401', name: 'Lacivert' } }));

    const { offers } = await collectOffers(WATCH, fakeClient({ search: async () => grid }), STORE);

    assert.deepEqual(offers.map((offer) => offer.key).sort(), ['01255732:401', '01255732:700', '01255732:800']);
    assert.deepEqual(offers.filter((offer) => matchesWatch(offer, WATCH)).map((offer) => offer.colorId), ['700']);
  });

  test('a huge result set is read whole: the watched coat among thousands of other products is found', async () => {
    const cards = Array.from({ length: 3000 }, (_, index) => otherProductCard(index));
    cards.splice(1500, 0, card({ kurus: 59000 }));
    const grid = gridOf(...cards);

    const product = await collectOffers(WATCH, fakeClient({ search: async () => grid }), STORE);
    const search = await collectOffers({ ...SEARCH_WATCH, queries: ['kaban'] }, fakeClient({ search: async () => grid }), STORE);

    assert.deepEqual(product.offers.map((offer) => offer.key), ['01255732:700']);
    assert.equal(search.offers.length, 3001);
  });
});

describe('search pagination (search watches)', () => {
  const pageOf = (cards, pagination) => ({ ...gridOf(...cards), context: { gridPaginationInfo: pagination } });

  test('next-page tokens are followed, but never past three pages even if Zara keeps offering more', async (t) => {
    let served = 0;
    const client = fakeClient({ search: async () => { served += 1; return pageOf([otherProductCard(served)], { hasNextPage: true, token: `T${served}` }); } });

    const { offers, warnings } = await withInstantGaps(t, () => collectOffers(SEARCH_WATCH, client, STORE));

    assert.deepEqual(client.searches.map((input) => input.token), [undefined, 'T1', 'T2']);
    assert.equal(offers.length, 3);
    assert.deepEqual(warnings, []);
  });

  test('a token that repeats cannot make the search loop, and the repeated page is not counted twice', async (t) => {
    const client = fakeClient({ search: async () => pageOf([otherProductCard(7)], { hasNextPage: true, token: 'AYNI' }) });

    const { offers } = await withInstantGaps(t, () => collectOffers(SEARCH_WATCH, client, STORE));

    assert.equal(client.searches.length, 3);
    assert.equal(offers.length, 1);
  });

  test('"more pages" without a token, or a token without "more pages", reads one page only', async (t) => {
    for (const pagination of [{ hasNextPage: true }, { hasNextPage: true, token: '' }, { hasNextPage: false, token: 'T2' }, { token: 'T2' }, undefined]) {
      const client = fakeClient({ search: async () => pageOf([otherProductCard(1)], pagination) });

      await withInstantGaps(t, () => collectOffers(SEARCH_WATCH, client, STORE));

      assert.equal(client.searches.length, 1, JSON.stringify(pagination));
      t.mock.timers.reset();
    }
  });

  test('a third page that fails keeps the first two pages and names the gap', async (t) => {
    const client = fakeClient({
      search: async ({ token }) => {
        if (token === 'T2') throw new Error('Arama HTTP 503 döndü');
        return pageOf([otherProductCard(token ? 2 : 1)], { hasNextPage: true, token: token ? 'T2' : 'T1' });
      },
    });

    const { offers, warnings } = await withInstantGaps(t, () => collectOffers(SEARCH_WATCH, client, STORE));

    assert.equal(offers.length, 2);
    assert.match(warnings[0], /"kaban" 3\. sayfa alınamadı: Arama HTTP 503/);
  });

  test('a second page in an unreadable format keeps the first page and warns', async (t) => {
    const unreadable = otherProductCard(2);
    unreadable.pricing = { price: { amount: 'yeni biçim' } };
    const client = fakeClient({ search: async ({ token }) => (token ? pageOf([unreadable], {}) : pageOf([otherProductCard(1)], { hasNextPage: true, token: 'T1' })) });

    const { offers, warnings } = await withInstantGaps(t, () => collectOffers(SEARCH_WATCH, client, STORE));

    assert.equal(offers.length, 1);
    assert.match(warnings[0], /2\. sayfa alınamadı: .*hiçbiri okunamadı/);
  });

  test('a failing query is a warning next to a working one; all failing, or no results at all, is an error', async (t) => {
    const watch = { ...SEARCH_WATCH, queries: ['kaban', 'kürk'] };
    const mixed = fakeClient({ search: async ({ query }) => { if (query === 'kaban') throw new Error('Arama HTTP 403 döndü'); return gridOf(otherProductCard(1)); } });
    const partly = await withInstantGaps(t, () => collectOffers(watch, mixed, STORE));
    assert.equal(partly.offers.length, 1);
    assert.match(partly.warnings[0], /"kaban": Arama HTTP 403/);
    t.mock.timers.reset();

    const broken = fakeClient({ search: async ({ query }) => { throw new Error(`${query} kapalı`); } });
    await assert.rejects(withInstantGaps(t, () => collectOffers(watch, broken, STORE)), /kaban kapalı.*kürk kapalı/);
    t.mock.timers.reset();

    await assert.rejects(withInstantGaps(t, () => collectOffers(watch, fakeClient(), STORE)), /hiç ürün döndürmedi/);
  });
});

describe('merging the search card with the product page', () => {
  const PAGE_PHOTO = 'https://static.zara.net/photos/page-e1.jpg?w={width}';
  const CARD_PHOTO = 'https://static.zara.net/photos/card.jpg?w={width}';
  const withPagePhoto = (page) => {
    page.product.detail.colors[0].xmedia = [{ type: 'image', name: '01255732700-e1', url: PAGE_PHOTO }];
    return page;
  };
  const withCardPhoto = (component) => ({ ...component, media: [{ asset: { type: 'image', url: CARD_PHOTO } }] });

  test('prices that disagree: each size takes the cheaper copy that can be bought, whole, and the headline is the lower price', async () => {
    const page = pageWith([{ kurus: 90000, availability: 'in_stock' }]);
    const search = gridOf(card({ kurus: 70000 })); // XS S out, M low, L XL in, XXL out

    const { offers } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => search }), STORE);

    assert.equal(offers.length, 1);
    assert.equal(offers[0].price, 700);
    assert.deepEqual(sizeSummary(offers[0]), ['XS:in_stock@900', 'S:in_stock@900', 'M:low_on_stock@700', 'L:in_stock@700', 'XL:in_stock@700', 'XXL:in_stock@900']);
    assert.deepEqual(sizesAtTarget(offers[0], WATCH), ['M', 'L', 'XL']);
  });

  test('stock that disagrees per size: a size one copy can sell counts, never with the other copy\'s price', async () => {
    const page = pageWith([{ kurus: 70000, sizes: SIZES_WITHOUT_PRICE.map((size) => ({ ...size, availability: size.name === 'L' ? 'in_stock' : 'out_of_stock' })) }]);
    const search = card({ kurus: 90000, availability: 'out_of_stock' });
    search.sizes.find((size) => size.nomenclature.name === 'M').availability = 'in_stock';

    const { offers } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => gridOf(search) }), STORE);

    assert.deepEqual(sizesAtTarget(offers[0], WATCH), ['L'], 'L in stock at 700 TL on the page; M in stock only at 900 TL');
    assert.ok(sizeSummary(offers[0]).includes('M:in_stock@900'));
  });

  test('a size only one copy knows is kept from that copy', async () => {
    const page = pageWith([{ kurus: 59000, sizes: [...SIZES_WITHOUT_PRICE.map((size) => ({ ...size, availability: 'out_of_stock' })), { name: 'XXXL', availability: 'in_stock' }] }]);
    const search = card({ kurus: 59000, availability: 'out_of_stock' });
    search.sizes = [{ ...search.sizes[0], nomenclature: { name: 'XXS' }, availability: 'in_stock' }];

    const { offers } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => gridOf(search) }), STORE);

    assert.equal(offers[0].sizes.length, 8);
    assert.deepEqual(sizesAtTarget(offers[0], WATCH).sort(), ['XXS', 'XXXL']);
  });

  test('a photo present in only one copy is kept; with both, the same photo is used whichever signal answers first', async () => {
    const run = async ({ pagePhoto, cardPhoto, pageFirst }) => {
      const page = pageWith([{ kurus: 59000 }]);
      const component = card({ kurus: 59000 });
      const client = fakeClient({
        page: async () => { await delay(pageFirst ? 0 : 5); return { listed: true, json: pagePhoto ? withPagePhoto(page) : page }; },
        search: async () => { await delay(pageFirst ? 5 : 0); return gridOf(cardPhoto ? withCardPhoto(component) : component); },
      });
      return (await collectOffers(WATCH, client, STORE)).offers[0].imageUrl;
    };
    const pageUrl = PAGE_PHOTO.replace('{width}', '750');
    const cardUrl = CARD_PHOTO.replace('{width}', '750');

    assert.equal(await run({ pagePhoto: true, cardPhoto: false }), pageUrl);
    assert.equal(await run({ pagePhoto: false, cardPhoto: true }), cardUrl);
    assert.equal(await run({ pagePhoto: false, cardPhoto: false }), null);
    const both = await run({ pagePhoto: true, cardPhoto: true, pageFirst: true });
    assert.ok([pageUrl, cardUrl].includes(both));
    assert.equal(await run({ pagePhoto: true, cardPhoto: true, pageFirst: false }), both);
  });

  test('the merged offer does not depend on which signal answers first', async () => {
    const run = async (pageDelay, searchDelay) => {
      const client = fakeClient({
        page: async () => { await delay(pageDelay); return { listed: true, json: pageWith([{ kurus: 90000, availability: 'in_stock' }]) }; },
        search: async () => { await delay(searchDelay); return gridOf(card({ kurus: 70000 })); },
      });
      return collectOffers(WATCH, client, STORE);
    };

    assert.deepEqual(await run(0, 5), await run(5, 0));
  });

  test('reading never modifies Zara\'s answers', async () => {
    const page = deepFreeze(withPagePhoto(pageWith([{ kurus: 90000, availability: 'in_stock' }])));
    const search = deepFreeze(gridOf(withCardPhoto(card({ kurus: 70000 })), card({ kurus: 70000 })));

    const { offers } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => search }), STORE);

    assert.equal(offers.length, 1);
  });

  test('sizes a copy sends without names are not collapsed when merging, so a buyable one is not lost', async () => {
    const search = card({ kurus: 59000 });
    search.sizes.forEach((size, index) => {
      delete size.nomenclature;
      size.availability = index === 2 ? 'in_stock' : 'out_of_stock';
    });
    const stalePage = pageWith([{ kurus: 59000, availability: 'out_of_stock' }]);

    const searchOnly = await collectOffers(WATCH, fakeClient({ search: async () => gridOf(search) }), STORE);
    const merged = await collectOffers(WATCH, fakeClient({ page: listedPage(stalePage), search: async () => gridOf(search) }), STORE);

    assert.ok(sizesAtTarget(searchOnly.offers[0], WATCH).length > 0, 'the card alone says one size is in stock at 590 TL');
    assert.ok(sizesAtTarget(merged.offers[0], WATCH).length > 0, 'adding a stale page must not hide it');
  });
});

describe('product photos', () => {
  const GOOD = 'https://static.zara.net/assets/public/a/01255732700-e1.jpg?ts=1&w={width}';
  const UNUSABLE = [undefined, 42, 'http://static.zara.net/a.jpg?w={width}', 'https://cdn.example.com/a.jpg', 'https://static.zara.net.evil.example/a.jpg',
    'https://static.zara.net@evil.example/a.jpg', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '/assets/a.jpg'];

  const pagePhotoOf = (xmedia) => {
    const page = pageWith([{ kurus: 59000 }]);
    page.product.detail.colors[0].xmedia = xmedia;
    return parseProductPage(page, STORE)[0].imageUrl;
  };
  const cardPhotoOf = (media) => parseSearchGrid(gridOf(card({ kurus: 59000, media })), STORE)[0].imageUrl;

  test('a product page photo is kept only when it is an https image on static.zara.net, sized to 750', () => {
    for (const xmedia of [undefined, [], [null], [{ type: 'video', name: 'x-e1', url: GOOD }], [{ type: 'image' }]]) {
      assert.equal(pagePhotoOf(xmedia), null, JSON.stringify(xmedia));
    }
    for (const url of UNUSABLE) assert.equal(pagePhotoOf([{ type: 'image', name: 'x-e1', url }]), null, String(url));
    assert.equal(pagePhotoOf([{ type: 'image', name: 'x-e1', url: GOOD }]), GOOD.replace('{width}', '750'));
    assert.equal(pagePhotoOf([{ type: 'image', name: 'x-e1', url: 'https://static.zara.net/a.jpg' }]), 'https://static.zara.net/a.jpg', 'no {width} placeholder: used as is');
  });

  test('a search card photo is kept only when it is an https image on static.zara.net, sized to 750', () => {
    for (const media of [undefined, [], [null], [{}], [{ asset: null }], [{ asset: { type: 'video', url: GOOD } }]]) {
      assert.equal(cardPhotoOf(media), null, JSON.stringify(media));
    }
    for (const url of UNUSABLE) assert.equal(cardPhotoOf([{ asset: { type: 'image', url } }]), null, String(url));
    assert.equal(cardPhotoOf([{ asset: { type: 'image', url: GOOD } }]), GOOD.replace('{width}', '750'));
  });

  test('a photo field in a new shape never costs the offer: it is read without a photo', async () => {
    for (const shape of [{}, 'foto', 7, { url: GOOD }]) {
      const page = pageWith([{ kurus: 59000 }]);
      page.product.detail.colors[0].xmedia = shape;
      const search = gridOf(card({ kurus: 59000, media: shape }));

      const { offers, warnings } = await collectOffers(WATCH, fakeClient({ page: listedPage(page), search: async () => search }), STORE);

      assert.deepEqual(warnings, [], JSON.stringify(shape));
      assert.equal(offers[0].imageUrl, null);
      assert.deepEqual(sizesAtTarget(offers[0], WATCH), ['M', 'L', 'XL']);
    }
  });

  test('an unusable first-choice photo falls back to another usable Zara photo', () => {
    const usable = 'https://static.zara.net/assets/public/a/01255732700-p.jpg?w={width}';

    assert.equal(pagePhotoOf([{ type: 'image', name: 'x-p', url: usable }, { type: 'image', name: 'x-e1', url: 'http://static.zara.net/e1.jpg' }]), usable.replace('{width}', '750'));
    assert.equal(cardPhotoOf([{ asset: { type: 'image', url: 'https://cdn.example.com/a.jpg' } }, { asset: { type: 'image', url: usable } }]), usable.replace('{width}', '750'));
  });
});
