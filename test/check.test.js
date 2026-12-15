// End-to-end flow of the check cycle against a scripted Zara: gone -> relisted -> on sale at target.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { judgeRun, runCheck } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { createZaraClient } from '../src/zara-client.js';
import { fixture, jsonResponse, silentLogger } from './helpers.js';

const MINUTE = 60_000;
const START = 1_800_000_000_000;

const BASE_CONFIG = Object.freeze({
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  watches: [
    { id: 'hedef', type: 'product', label: 'Hedef kaban', seoId: '01255732', ref: '1255/732', slug: 'suni-kurk-kombine-kisa-kaban', colorIncludesAny: ['kahve'], targetPrice: 590 },
  ],
  notify: { ntfy: { enabled: false }, windowsToast: false },
});
const CONFIG = validateConfig(BASE_CONFIG);

function pageAtPrice(kurus) {
  const page = structuredClone(fixture('page-listed.json'));
  for (const color of page.product.detail.colors) {
    color.oldPrice = color.price;
    color.price = kurus;
    for (const size of color.sizes) size.price = kurus;
  }
  return page;
}

/** A fake Zara whose product page and search answers can be swapped between cycles. */
function createScriptedZara(config = CONFIG) {
  const zara = { page: jsonResponse(410, fixture('page-gone.json')), search: jsonResponse(200, { components: {} }), searchCalls: [] };
  const fetchImpl = async (url) => {
    if (!url.includes('/grids/search')) return zara.page;
    zara.searchCalls.push(new URL(url).searchParams);
    return typeof zara.search === 'function' ? zara.search(new URL(url).searchParams) : zara.search;
  };
  return { zara, client: createZaraClient({ store: config.store, fetchImpl, retryDelayMs: 0 }) };
}

/** Records every send; `failingTypes` lists event types whose delivery fails. */
function createRecordingNotifier({ failing = false, failingTypes = [] } = {}) {
  const sent = [];
  const notifier = {
    hasRemoteChannel: true,
    send: async (event, options = {}) => {
      sent.push({ ...event, remoteOnly: options.remoteOnly === true });
      const delivered = !failing && !failingTypes.includes(event.type);
      return { delivered, failed: delivered ? [] : ['telegram'] };
    },
  };
  return { sent, notifier };
}

const typesOf = (sent) => sent.map((event) => event.type);

async function cycle(context, state, minutes, config = CONFIG) {
  return runCheck({ config, state, client: context.client, notifier: context.notifier, logger: silentLogger, now: START + minutes * MINUTE });
}

test('stays quiet while gone, then alerts on relisting and on reaching the target price', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };

  const gone = await cycle(context, { watches: {}, health: {} }, 0);
  assert.deepEqual(typesOf(sent), ['HEARTBEAT']);
  assert.deepEqual(gone.errors, []);
  assert.equal(gone.hasListedProduct, false);

  zara.page = jsonResponse(200, fixture('page-listed.json'));
  const relisted = await cycle(context, gone.nextState, 1);
  assert.deepEqual(typesOf(sent), ['HEARTBEAT', 'LISTED']);
  assert.equal(relisted.hasListedProduct, true);

  zara.page = jsonResponse(200, pageAtPrice(59000));
  const onSale = await cycle(context, relisted.nextState, 2);
  assert.deepEqual(typesOf(sent), ['HEARTBEAT', 'LISTED', 'TARGET_HIT']);
  assert.match(sent[2].message, /Alınabilir beden: M, L, XL/);
  assert.equal(onSale.nextState.watches.hedef.offers['01255732:700'].hit, true);

  await cycle(context, onSale.nextState, 3);
  assert.equal(sent.length, 3, 'no duplicate alert one minute later');
});

test('a lost state reports an already listed product calmly, and still raises the target alert', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageAtPrice(59000));

  await cycle({ client, notifier }, { watches: {}, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(typesOf(sent), ['LISTED', 'TARGET_HIT']);
  assert.equal(sent[0].priority, 3, 'first sight is not announced as a relisting alarm');
});

test('detects the relisting through search alone when the product page is blocked', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(403, 'Access Denied');
  zara.search = jsonResponse(200, fixture('search-ref.json'));

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(typesOf(sent), ['LISTED']);
  assert.equal(result.errors.length, 1, 'the blocked page is still reported as a problem');
});

test('with one of the two signals down, "not found" is a partial check: no false delisting, still proof of life', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(403, 'Access Denied');
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const result = await cycle({ client, notifier }, previous, 0);

  assert.deepEqual(sent, [], 'no false "delisted" alert');
  assert.equal(result.nextState.watches.hedef.listed, true);
  assert.equal(result.errors.length, 1, 'the broken source is still reported');
  assert.equal(result.uncheckedWatches, 0, 'the working source still watches: no false DOWN');
  assert.equal(result.nextState.health.consecutiveFailures, 0);
});

test('reports an error instead of "delisted" when the listed page cannot be parsed', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const unreadable = structuredClone(fixture('page-listed.json'));
  for (const color of unreadable.product.detail.colors) {
    color.price = { amount: 6290 };
    for (const size of color.sizes) size.price = { amount: 6290 };
  }
  zara.page = jsonResponse(200, unreadable);
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const result = await cycle({ client, notifier }, previous, 0);

  assert.deepEqual(sent, []);
  assert.match(result.errors[0], /hiçbiri okunamadı/);
  assert.equal(result.nextState.watches.hedef.listed, true);
});

test('reports a page that answers with a different product instead of reading it as "not listed"', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const other = structuredClone(fixture('page-listed.json'));
  other.product.seo.seoProductId = '09999999';
  zara.page = jsonResponse(200, other);

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(sent, []);
  assert.match(result.errors[0], /başka bir ürünü gösteriyor/);
  assert.equal(result.uncheckedWatches, 0, 'the reference search still watches the coat: a partial check, not a blind one');
});

test('a product id that Zara starts sending as a number still finds the product', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const page = pageAtPrice(59000);
  page.product.seo.seoProductId = 1255732;
  zara.page = jsonResponse(200, page);

  await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(typesOf(sent), ['LISTED', 'TARGET_HIT']);
});

test('a block page served with status 410 is an error, never a delisting', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(410, '<html>Access Denied</html>');
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const result = await cycle({ client, notifier }, previous, 0);

  assert.deepEqual(sent, [], 'no false "delisted" message');
  assert.equal(result.nextState.watches.hedef.listed, true);
  assert.match(result.errors[0], /engelleme sayfası/);
  assert.equal(result.uncheckedWatches, 0, 'the reference search still watches the coat');
});

/** A product page of the fixture product in the given colours, each at its own price (kuruş) and stock. */
function pageWithColours(colours) {
  const page = structuredClone(fixture('page-listed.json'));
  const template = page.product.detail.colors[0];
  page.product.detail.colors = colours.map(({ id, name, kurus, availability }) => ({
    ...structuredClone(template),
    id,
    name,
    price: kurus,
    oldPrice: 629000,
    sizes: template.sizes.map((size) => ({ ...size, price: kurus, ...(availability ? { availability } : {}) })),
  }));
  return page;
}

const TARGET_800 = validateConfig({ ...BASE_CONFIG, watches: [{ ...BASE_CONFIG.watches[0], colorIds: ['700'], targetPrice: 800 }] });

test('a sale anywhere at or below the target raises the alarm: 620 TL, 799 TL and exactly 800 TL', async () => {
  for (const kurus of [62000, 79900, 80000]) {
    const { zara, client } = createScriptedZara(TARGET_800);
    const { sent, notifier } = createRecordingNotifier();
    zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus }]));

    await cycle({ client, notifier }, { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

    assert.deepEqual(typesOf(sent), ['TARGET_HIT'], `${kurus / 100} TL`);
    assert.equal(sent[0].priority, 5);
  }
});

test('a price cut that stays above the target is still reported, and the relisting rings whatever the price', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };

  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 369000 }]));
  const relisted = await cycle(context, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);
  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 82000 }]));
  await cycle(context, relisted.nextState, 1, TARGET_800);

  assert.deepEqual(typesOf(sent), ['LISTED', 'PRICE_DROP']);
  assert.equal(sent[0].priority, 5, 'the relisting itself is the loud alarm');
  assert.match(sent[1].title, /3\.690 TL -> 820 TL/);
});

test('the wanted colour renamed by Zara is still recognised by its colour code', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Espresso', kurus: 59000 }]));

  await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), ['LISTED', 'TARGET_HIT']);
  assert.ok(sent.every((event) => event.priority === 5));
});

test('another colour never rings the relisting alarm, but a sale on it is still reported once', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };
  const start = { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } };

  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 369000 }]));
  const black = await cycle(context, start, 0, TARGET_800);
  assert.deepEqual(typesOf(sent), ['OTHER_COLOUR'], 'one calm note, no LISTED alarm');
  assert.equal(sent[0].priority, 3);
  assert.equal(black.nextState.watches.hedef.listed, false);
  assert.equal(black.hasListedProduct, false);

  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 59000 }]));
  let state = (await cycle(context, black.nextState, 1, TARGET_800)).nextState;
  for (let minute = 31; minute <= 400; minute += 30) state = (await cycle(context, state, minute, TARGET_800)).nextState;
  const hits = sent.filter((event) => event.type === 'TARGET_HIT');
  assert.equal(hits.length, 1, 'another colour gets one alert, no reminder series');
  assert.equal(hits[0].priority, 4);
  assert.match(hits[0].title, /BAŞKA RENK/);
});

test('the wanted colour appearing next to an already listed other colour rings the relisting alarm', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };

  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 369000 }]));
  const black = await cycle(context, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);
  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 369000 }, { id: '700', name: 'Kahverengi', kurus: 369000 }]));
  await cycle(context, black.nextState, 1, TARGET_800);

  assert.deepEqual(typesOf(sent), ['OTHER_COLOUR', 'LISTED']);
  assert.equal(sent[1].priority, 5);
});

test('when the search card and the product page disagree on stock, a size either one can sell counts', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  // The page (maybe cached) says sold out; the fresh search card says L and XL can be bought, at 590 TL.
  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 59000, availability: 'out_of_stock' }]));
  zara.search = jsonResponse(200, searchCard({ kurus: 59000 }));

  await cycle({ client, notifier }, { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), ['TARGET_HIT']);
  assert.match(sent[0].message, /Alınabilir beden: M, L, XL/);
});

/** The reference search answering with the fixture product, at a price (kuruş), in a colour and stock of choice. */
function searchCard({ kurus = 629000, colour = { id: '700', name: 'Kahverengi' }, availability } = {}) {
  const search = structuredClone(fixture('search-ref.json'));
  for (const component of Object.values(search.components)) {
    component.pricing.price.current.value = kurus;
    component.color = colour;
    for (const size of component.sizes ?? []) {
      if (size.pricing?.price?.current) size.pricing.price.current.value = kurus;
      if (availability) size.availability = availability;
    }
  }
  return search;
}

test('"in stock at 900 TL" and "sold out at 700 TL" never merge into a buy-now alarm', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 70000, availability: 'out_of_stock' }]));
  zara.search = jsonResponse(200, searchCard({ kurus: 90000 }));

  await cycle({ client, notifier }, { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), [], 'neither copy says a size can be bought at or below 800 TL');
});

test('a product page with an empty colour list means nothing on offer, not an error', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const empty = structuredClone(fixture('page-listed.json'));
  empty.product.detail.colors = [];
  zara.page = jsonResponse(200, empty);

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(result.errors, []);
  assert.equal(result.uncheckedWatches, 0);
  assert.deepEqual(sent, []);
});

test('one source failing for a run never takes the listing back, so no false delisting and relisting', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };
  const listed = { watches: { hedef: { listed: true, wantedSeenAt: START, offers: {} } }, health: { lastHeartbeatAt: START } };

  // The page fails and the search card shows only another colour (Zara may leave a sold-out colour out).
  zara.page = jsonResponse(403, 'Access Denied');
  zara.search = jsonResponse(200, searchCard({ colour: { id: '800', name: 'Siyah' } }));
  const partial = await cycle(context, listed, 0, TARGET_800);
  assert.equal(partial.nextState.watches.hedef.listed, true);

  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 629000 }]));
  zara.search = jsonResponse(200, searchCard());
  await cycle(context, partial.nextState, 1, TARGET_800);

  assert.ok(!typesOf(sent).includes('DELISTED'), 'no false "delisted"');
  assert.ok(!typesOf(sent).includes('LISTED'), 'no false relisting alarm');
});

test('a lost "other colour" note is sent again on the next run', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 369000 }]));
  const start = { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } };

  const lost = await cycle({ client, ...createRecordingNotifier({ failingTypes: ['OTHER_COLOUR'] }) }, start, 0, TARGET_800);
  const working = createRecordingNotifier();
  await cycle({ client, notifier: working.notifier }, lost.nextState, 1, TARGET_800);

  assert.deepEqual(lost.undelivered.map((event) => event.type), ['OTHER_COLOUR']);
  assert.deepEqual(typesOf(working.sent), ['OTHER_COLOUR']);
});

test('the delisting note says so when the product is still on sale in another colour', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 369000 }]));
  const previous = { watches: { hedef: { listed: true, offers: { '01255732:800': { price: 3690, hit: false, hitSizes: [], notifyCount: 0 } } } }, health: { lastHeartbeatAt: START } };

  await cycle({ client, notifier }, previous, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), ['DELISTED']);
  assert.match(sent[0].message, /başka renklerde hâlâ listede/);
});

test('a search page that fails after the first one keeps what the first page showed', async () => {
  const config = validateConfig({
    ...BASE_CONFIG,
    watches: [{ id: 'benzer', type: 'search', label: 'Benzer', queries: ['kaban'], targetPrice: 2000, nameIncludesAll: ['kemerli'] }],
  });
  const { zara, client } = createScriptedZara(config);
  const { sent, notifier } = createRecordingNotifier();
  const firstPage = { ...fixture('search-mixed.json'), context: { gridPaginationInfo: { hasNextPage: true, token: 'SAYFA2' } } };
  zara.search = (params) => (params.get('token') === 'SAYFA2' ? jsonResponse(403, 'blocked') : jsonResponse(200, firstPage));

  const result = await cycle({ client, notifier }, { watches: {}, health: { lastHeartbeatAt: START } }, 0, config);

  assert.ok(typesOf(sent).includes('TARGET_HIT'), 'the 1.690 TL coat on page 1 still raises the alert');
  assert.match(result.errors[0], /2\. sayfa alınamadı/);
  assert.equal(result.uncheckedWatches, 0, 'the watch was checked, only partly');
});

test('a watch entry saved as null starts that watch afresh instead of crashing', async () => {
  const { zara, client } = createScriptedZara();
  const { notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageAtPrice(59000));

  const result = await cycle({ client, notifier }, { watches: { hedef: null }, health: null }, 0);

  assert.equal(result.nextState.watches.hedef.listed, true);
});

test('retries a lost alert on the next cycle, phone channels only', async () => {
  const { zara, client } = createScriptedZara();
  zara.page = jsonResponse(200, pageAtPrice(59000));
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const failed = await cycle({ client, ...createRecordingNotifier({ failing: true }) }, previous, 0);
  assert.equal(failed.nextState.watches.hedef.retryRemoteOnly, true);
  assert.equal(failed.nextState.watches.hedef.listed, true);
  assert.deepEqual(failed.errors, [], 'Zara itself was fine');
  assert.deepEqual(failed.undelivered.map((event) => event.type), ['TARGET_HIT']);

  const working = createRecordingNotifier();
  const retried = await cycle({ client, notifier: working.notifier }, failed.nextState, 1);
  assert.deepEqual(typesOf(working.sent), ['TARGET_HIT']);
  assert.equal(working.sent[0].remoteOnly, true, 'the PC toast and browser tab are not repeated');
  assert.equal(retried.nextState.watches.hedef.retryRemoteOnly, undefined);
});

test('retries when only one of two alerts in a cycle was lost', async () => {
  const { zara, client } = createScriptedZara();
  zara.page = jsonResponse(200, pageAtPrice(59000));
  const previous = { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } };
  const flaky = createRecordingNotifier({ failingTypes: ['TARGET_HIT'] });

  const first = await cycle({ client, notifier: flaky.notifier }, previous, 0);
  const working = createRecordingNotifier();
  await cycle({ client, notifier: working.notifier }, first.nextState, 1);

  assert.deepEqual(typesOf(flaky.sent), ['LISTED', 'TARGET_HIT']);
  assert.deepEqual(typesOf(working.sent), ['TARGET_HIT'], 'only the lost alert is sent again');
});

test('alerts that the monitor is blind after repeated failures and announces recovery', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };
  zara.page = jsonResponse(503, 'unavailable');
  zara.search = jsonResponse(503, 'unavailable');

  let state = { watches: {}, health: { lastHeartbeatAt: START } };
  for (let minute = 0; minute < CONFIG.failureThreshold; minute += 1) {
    state = (await cycle(context, state, minute)).nextState;
  }
  assert.deepEqual(typesOf(sent), ['MONITOR_DOWN']);

  zara.page = jsonResponse(410, fixture('page-gone.json'));
  zara.search = jsonResponse(200, { components: {} });
  await cycle(context, state, 10);
  assert.deepEqual(typesOf(sent), ['MONITOR_DOWN', 'MONITOR_RECOVERED']);
});

test('sends the "monitor is down" alert again when it could not be delivered', async () => {
  const { zara, client } = createScriptedZara();
  zara.page = jsonResponse(503, 'unavailable');
  zara.search = jsonResponse(503, 'unavailable');
  const offline = createRecordingNotifier({ failing: true });

  let state = { watches: {}, health: { lastHeartbeatAt: START } };
  for (let minute = 0; minute < CONFIG.failureThreshold; minute += 1) {
    state = (await cycle({ client, notifier: offline.notifier }, state, minute)).nextState;
  }
  const online = createRecordingNotifier();
  await cycle({ client, notifier: online.notifier }, state, CONFIG.failureThreshold);

  assert.deepEqual(typesOf(offline.sent), ['MONITOR_DOWN']);
  assert.deepEqual(typesOf(online.sent), ['MONITOR_DOWN']);
});

test('reports a long pause between two runs', async () => {
  const { client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const state = { watches: {}, health: { lastHeartbeatAt: START, lastRunAt: START } };

  await cycle({ client, notifier }, state, 3 * 60);

  assert.deepEqual(typesOf(sent), ['MONITOR_GAP']);
  assert.match(sent[0].title, /3 saat çalışmadı/);
});

test('follows the search pages so matches beyond the first page are seen', async () => {
  const config = validateConfig({
    ...BASE_CONFIG,
    watches: [{ id: 'benzer', type: 'search', label: 'Benzer', queries: ['kaban'], targetPrice: 2000, nameIncludesAll: ['kemerli'] }],
  });
  const { zara, client } = createScriptedZara(config);
  const { sent, notifier } = createRecordingNotifier();
  const firstPage = { ...fixture('search-ref.json'), context: { gridPaginationInfo: { hasNextPage: true, token: 'SAYFA2' } } };
  const secondPage = { ...fixture('search-mixed.json'), context: { gridPaginationInfo: { hasNextPage: false } } };
  zara.search = (params) => jsonResponse(200, params.get('token') === 'SAYFA2' ? secondPage : firstPage);

  await cycle({ client, notifier }, { watches: {}, health: { lastHeartbeatAt: START } }, 0, config);

  assert.deepEqual(zara.searchCalls.map((params) => params.get('token')), [null, 'SAYFA2']);
  assert.ok(typesOf(sent).includes('TARGET_HIT'), 'the 1.690 TL coat on page 2 raises the alert');
});

test('judges a run: only lost alerts or a lost state turn it red; proof of life only after a real check', async () => {
  const run = ({ failures = 0, lostRuns = 0, undelivered = [], errors = [], unchecked = 0 }) => ({
    nextState: { health: { consecutiveFailures: failures, consecutiveLostRuns: lostRuns } },
    undelivered,
    errors,
    uncheckedWatches: unchecked,
  });
  const judge = (input, saveFailed = false) => judgeRun(run(input), { saveFailed, failureThreshold: 3 });

  assert.deepEqual(judge({}), { broken: false, down: false, degraded: false, ping: 'success' });
  assert.deepEqual(judge({ errors: ['page 403'] }), { broken: false, down: false, degraded: true, ping: 'success' }, 'one source down, watch still checked');
  assert.deepEqual(judge({ failures: 1, errors: ['HTTP 503'], unchecked: 1 }), { broken: false, down: false, degraded: true, ping: 'skip' }, 'a blind run is no proof of life');
  assert.deepEqual(judge({ failures: 3, errors: ['HTTP 403'], unchecked: 2 }), { broken: false, down: true, degraded: true, ping: 'skip' }, 'an outage stays green: Telegram and the switch report it');
  assert.deepEqual(judge({ lostRuns: 1, undelivered: [{ type: 'TARGET_HIT' }] }), { broken: false, down: false, degraded: false, ping: 'success' }, 'one lost alert is retried next run, no alarm yet');
  assert.deepEqual(judge({ lostRuns: 2, undelivered: [{ type: 'TARGET_HIT' }] }), { broken: true, down: false, degraded: false, ping: 'fail' }, 'lost twice in a row: the phone is really cut off');
  assert.deepEqual(judge({}, true), { broken: true, down: false, degraded: false, ping: 'fail' });
});

test('only an alert that matters, lost in two runs in a row, counts as lost; a lost heartbeat never does', async () => {
  const { zara, client } = createScriptedZara();
  const quietState = { watches: {}, health: {} };
  const lostHeartbeat = await cycle({ client, ...createRecordingNotifier({ failing: true }) }, quietState, 0);
  assert.deepEqual(lostHeartbeat.undelivered.map((event) => event.type), ['HEARTBEAT']);
  assert.equal(lostHeartbeat.nextState.health.consecutiveLostRuns, 0);
  assert.equal(judgeRun(lostHeartbeat, { saveFailed: false, failureThreshold: 3 }).ping, 'success');

  zara.page = jsonResponse(200, pageAtPrice(59000));
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };
  const first = await cycle({ client, ...createRecordingNotifier({ failing: true }) }, previous, 0);
  assert.equal(first.nextState.health.consecutiveLostRuns, 1);
  assert.equal(judgeRun(first, { saveFailed: false, failureThreshold: 3 }).ping, 'success', 'one Telegram blip: retried next run');

  const second = await cycle({ client, ...createRecordingNotifier({ failing: true }) }, first.nextState, 5);
  assert.equal(second.nextState.health.consecutiveLostRuns, 2);
  assert.equal(judgeRun(second, { saveFailed: false, failureThreshold: 3 }).ping, 'fail');

  const healed = await cycle({ client, ...createRecordingNotifier() }, second.nextState, 10);
  assert.equal(healed.nextState.health.consecutiveLostRuns, 0);
  assert.equal(judgeRun(healed, { saveFailed: false, failureThreshold: 3 }).ping, 'success');
});

test('a run where Zara could not be checked at all reports the watch as unchecked', async () => {
  const { zara, client } = createScriptedZara();
  const { notifier } = createRecordingNotifier();
  zara.page = jsonResponse(503, 'unavailable');
  zara.search = jsonResponse(503, 'unavailable');

  const result = await cycle({ client, notifier }, { watches: {}, health: { lastHeartbeatAt: START } }, 0);

  assert.equal(result.uncheckedWatches, 1);
  assert.equal(result.nextState.health.consecutiveFailures, 1);
});

test('a search card of the watched product that cannot be read is reported, even next to readable cards', async () => {
  const { zara, client } = createScriptedZara();
  const { notifier } = createRecordingNotifier();
  const search = { components: { ...fixture('search-mixed.json').components, ...structuredClone(fixture('search-ref.json')).components } };
  for (const component of Object.values(search.components)) {
    if (component.identifier.displayReference === '1255/732') component.pricing = { price: { amount: 'yeni biçim' } };
  }
  zara.search = jsonResponse(200, search);

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.match(result.errors[0], /kartı okunamadı/);
});

test('a source that stays broken cannot keep a vanished product "listed" for good: its return still rings', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const context = { client, notifier };
  let state = { watches: { hedef: { listed: true, wantedSeenAt: START, offers: {} } }, health: { lastHeartbeatAt: START } };

  zara.page = jsonResponse(403, 'Access Denied');
  zara.search = jsonResponse(200, searchCard({ colour: { id: '800', name: 'Siyah' } }));
  for (let minute = 0; minute <= 90; minute += 10) state = (await cycle(context, state, minute, TARGET_800)).nextState;
  assert.equal(state.watches.hedef.listed, false, 'after an hour without the wanted colour the listing is taken back');

  zara.page = jsonResponse(200, pageWithColours([{ id: '800', name: 'Siyah', kurus: 629000 }, { id: '700', name: 'Kahverengi', kurus: 629000 }]));
  zara.search = jsonResponse(200, searchCard());
  await cycle(context, state, 100, TARGET_800);

  assert.ok(typesOf(sent).includes('LISTED'), 'the real return of the coat rings the relisting alarm');
});

test('copies that keep disagreeing on price do not repeat the price-drop note', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  let state = { watches: { hedef: { listed: true, wantedSeenAt: START, offers: {} } }, health: { lastHeartbeatAt: START } };
  // The fresh search card: sold out at 700 TL. The page, from different CDN edges, alternates between a
  // stale copy in stock at 900 TL and a fresh one that agrees with the search.
  zara.search = jsonResponse(200, searchCard({ kurus: 70000, availability: 'out_of_stock' }));

  for (let minute = 0; minute < 6; minute += 1) {
    zara.page = jsonResponse(200, minute % 2 === 0
      ? pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 90000 }])
      : pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 70000, availability: 'out_of_stock' }]));
    state = (await cycle({ client, notifier }, state, minute, TARGET_800)).nextState;
  }

  assert.deepEqual(typesOf(sent), [], 'nothing can be bought at or below 800 TL, and the price did not really move');
});

test('an unreadable card of the wanted colour is reported even next to a readable card of another colour', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { notifier } = createRecordingNotifier();
  const brown = searchCard();
  const black = searchCard({ colour: { id: '800', name: 'Siyah' } });
  for (const component of Object.values(brown.components)) component.pricing = { price: { amount: 'yeni biçim' } };
  zara.search = jsonResponse(200, { components: { a: Object.values(black.components)[0], b: Object.values(brown.components)[0] } });

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.match(result.errors.join(' '), /kartı okunamadı/);
});

test('a redirect to another product with no colours is still reported, not read as "not listed"', async () => {
  const { zara, client } = createScriptedZara();
  const { notifier } = createRecordingNotifier();
  const other = structuredClone(fixture('page-listed.json'));
  other.product.seo.seoProductId = '09999999';
  other.product.detail.colors = [];
  zara.page = jsonResponse(200, other);

  const result = await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.match(result.errors[0], /başka bir ürünü gösteriyor/);
});

test('the target alert names the price of the sizes that can actually be bought', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(200, pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 79000 }]));
  zara.search = jsonResponse(200, searchCard({ kurus: 50000, availability: 'out_of_stock' }));

  await cycle({ client, notifier }, { watches: { hedef: { listed: true, wantedSeenAt: START, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), ['TARGET_HIT']);
  assert.match(sent[0].title, /HEDEF FİYAT! 790 TL/, 'not the 500 TL of the sold-out copy');
});

test('a state saved before the "last seen" field existed keeps a listing through a short partial outage', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(403, 'Access Denied');
  zara.search = jsonResponse(200, searchCard({ colour: { id: '800', name: 'Siyah' } }));
  const oldState = { watches: { hedef: { listed: true, checkedAt: START, offers: {} } }, health: { lastHeartbeatAt: START } };

  await cycle({ client, notifier }, oldState, 5, TARGET_800);

  assert.ok(!typesOf(sent).includes('DELISTED'));
});

test('a buy-now alarm carries the product photo, also when the page and the search card are merged', async () => {
  const { zara, client } = createScriptedZara(TARGET_800);
  const { sent, notifier } = createRecordingNotifier();
  const page = pageWithColours([{ id: '700', name: 'Kahverengi', kurus: 62000 }]);
  page.product.detail.colors[0].xmedia = [{ type: 'image', name: '06318023700-e1', url: 'https://static.zara.net/p/06318023700-e1.jpg?w={width}' }];
  zara.page = jsonResponse(200, page);
  zara.search = jsonResponse(200, searchCard({ kurus: 62000 }));

  await cycle({ client, notifier }, { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } }, 0, TARGET_800);

  assert.deepEqual(typesOf(sent), ['TARGET_HIT']);
  assert.equal(sent[0].imageUrl, 'https://static.zara.net/p/06318023700-e1.jpg?w=750');
});

test('a lost alert does not bring back an old "missing since": the coat it was about was just seen', async () => {
  const { zara, client } = createScriptedZara();
  zara.page = jsonResponse(200, pageAtPrice(59000));
  const earlier = { price: 590, hit: true, hitSizes: ['XL'], announcedSizes: ['XL'], notifyCount: 1, lastNotifiedAt: START - 40 * MINUTE, missingSince: START - 50 * MINUTE };
  const previous = { watches: { hedef: { listed: true, wantedSeenAt: START - 5 * MINUTE, offers: { '01255732:700': earlier } } }, health: { lastHeartbeatAt: START } };

  const lost = await cycle({ client, ...createRecordingNotifier({ failing: true }) }, previous, 0);

  const record = lost.nextState.watches.hedef.offers['01255732:700'];
  assert.equal(record.missingSince, undefined, 'seen in this run');
  assert.equal(record.hit, true, 'the reminder is still owed');
});
