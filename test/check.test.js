// End-to-end flow of the check cycle against a scripted Zara: gone -> relisted -> on sale at target.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runCheck } from '../src/check.js';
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

test('treats "not found" as untrustworthy when one of the two signals is down', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  zara.page = jsonResponse(403, 'Access Denied');
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const result = await cycle({ client, notifier }, previous, 0);

  assert.deepEqual(sent, [], 'no false "delisted" alert');
  assert.deepEqual(result.nextState.watches.hedef, previous.watches.hedef);
  assert.equal(result.nextState.health.consecutiveFailures, 1);
});

test('reports an error instead of "delisted" when the listed page cannot be parsed', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const unreadable = structuredClone(fixture('page-listed.json'));
  for (const color of unreadable.product.detail.colors) color.price = { amount: 6290 };
  zara.page = jsonResponse(200, unreadable);
  const previous = { watches: { hedef: { listed: true, offers: {} } }, health: { lastHeartbeatAt: START } };

  const result = await cycle({ client, notifier }, previous, 0);

  assert.deepEqual(sent, []);
  assert.match(result.errors[0], /hiçbiri okunamadı/);
  assert.equal(result.nextState.watches.hedef.listed, true);
});

test('ignores a page that answers with a different product', async () => {
  const { zara, client } = createScriptedZara();
  const { sent, notifier } = createRecordingNotifier();
  const other = structuredClone(fixture('page-listed.json'));
  other.product.seo.seoProductId = '09999999';
  zara.page = jsonResponse(200, other);

  await cycle({ client, notifier }, { watches: { hedef: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START } }, 0);

  assert.deepEqual(sent, []);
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

test('judges a run: lost alerts or a long outage are red, a passing hiccup stays green', async () => {
  const { judgeRun } = await import('../src/check.js');
  const run = ({ failures = 0, undelivered = [], errors = [] }) => ({ nextState: { health: { consecutiveFailures: failures } }, undelivered, errors });
  const judge = (input, saveFailed = false) => judgeRun(run(input), { saveFailed, failureThreshold: 6 });

  assert.deepEqual(judge({}), { broken: false, degraded: false, ping: 'success' });
  assert.deepEqual(judge({ failures: 1, errors: ['HTTP 503'] }), { broken: false, degraded: true, ping: 'success' });
  assert.deepEqual(judge({ failures: 6, errors: ['HTTP 403'] }), { broken: true, degraded: false, ping: 'skip' });
  assert.deepEqual(judge({ undelivered: [{ type: 'TARGET_HIT' }] }), { broken: true, degraded: false, ping: 'fail' });
  assert.deepEqual(judge({}, true), { broken: true, degraded: false, ping: 'fail' });
});
