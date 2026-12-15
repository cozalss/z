// Many consecutive runs of the whole check cycle, the way GitHub Actions drives it every few minutes:
// a scripted Zara (product page, reference search, similar-coats search), a scripted Telegram and an
// injected clock. Every run is also held to the invariants in assertRunInvariants: runCheck never
// throws, the next state is plain JSON, every event is well formed, a buyable wanted coat at the
// target is always alarmed (or already was in the same episode), no false alarm, no reminder spam.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { judgeRun, runCheck } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { createZaraClient } from '../src/zara-client.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MIDNIGHT = Date.UTC(2026, 11, 24, 21, 0, 0); // 25 December 2026, 00:00 in Istanbul: sale night
const TARGET = 800;
const COAT_KEY = '06318023:700';
const BLACK_KEY = '06318023:800';

const RAW_CONFIG = Object.freeze({
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  remindMinutes: 30,
  maxReminders: 8,
  failureThreshold: 3,
  heartbeatHours: 24,
  watches: [
    { id: 'hedef', type: 'product', label: 'Suni Kürklü Kısa Kaban 6318/023', seoId: '06318023', ref: '6318/023', slug: 'kisa-suni-kurk-kaban', section: 'WOMAN', colorIncludesAny: ['kahve'], colorIds: ['700'], sizes: [], targetPrice: TARGET },
    // One query only: a second query (or page) makes collect.js wait 400 ms of real time per run.
    { id: 'benzer', type: 'search', label: 'Benzer kısa suni kürk kabanlar', queries: ['kısa suni kürk kaban'], section: 'WOMAN', nameIncludesAll: ['kürk', 'kısa'], nameExcludes: ['yakalı'], colorIncludesAny: ['kahve', 'çikolata', 'taba', 'tütün'], sizes: [], targetPrice: TARGET },
  ],
  notify: { telegram: { enabled: false }, windowsToast: false },
});
const CONFIG = validateConfig(RAW_CONFIG);
const SILENT = Object.freeze({ info: async () => {}, warn: async () => {}, error: async () => {} });

// ---------------------------------------------------------------------------------------------
// The model of what is on Zara right now

const SIZE_NAMES = ['XS', 'S', 'M', 'L', 'XL'];
const BUYABLE = new Set(['in_stock', 'low_on_stock']);

/** Every size in stock at `price`, except what `stock` says: { XL: 'out_of_stock' } or { S: { price: 790 } }. */
function sizesOf(price, stock = {}) {
  return SIZE_NAMES.map((name) => {
    const entry = stock[name] ?? {};
    const spec = typeof entry === 'string' ? { availability: entry } : entry;
    return { name, availability: spec.availability ?? 'in_stock', price: spec.price ?? price };
  });
}
const onlyInStock = (...names) => Object.fromEntries(SIZE_NAMES.filter((name) => !names.includes(name)).map((name) => [name, 'out_of_stock']));
const every = (availability) => Object.fromEntries(SIZE_NAMES.map((name) => [name, availability]));
const brown = (price, stock) => ({ id: '700', name: 'Kahverengi', price, sizes: sizesOf(price, stock) });
const black = (price, stock) => ({ id: '800', name: 'Siyah', price, sizes: sizesOf(price, stock) });

function similarCoat(n, price, { name = 'KISA SUNİ KÜRK KABAN', colourId = '700', colourName = 'Kahverengi', stock, wanted = true } = {}) {
  return { seoId: String(70_000_000 + n), ref: `${7000 + n}/100`, name, colourId, colourName, price, sizes: sizesOf(price, stock), wanted };
}
const BACKGROUND = Object.freeze([
  similarCoat(1, 2290),
  similarCoat(2, 1890, { name: 'KISA SUNİ KÜRK YAKALI KABAN', wanted: false }),
  similarCoat(3, 990, { colourId: '800', colourName: 'Siyah', wanted: false }),
]);

const isAtTarget = (item) => item.sizes.some((size) => BUYABLE.has(size.availability) && size.price <= TARGET);
const isWantedColour = (colour) => colour.id === '700' || colour.name.toLocaleLowerCase('tr-TR').includes('kahve');
const asSimilar = (colour) => ({ seoId: '06318023', ref: '6318/023', name: 'SUNİ KÜRKLÜ KISA KABAN', colourId: colour.id, colourName: colour.name, price: colour.price, sizes: colour.sizes });

// ---------------------------------------------------------------------------------------------
// Zara's answers, built from the model

const kurus = (tl) => Math.round(tl * 100);
const photo = (id) => `https://static.zara.net/photos/${id}-e1.jpg?w={width}`;
const respond = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

function productPage(colours) {
  return {
    viewName: 'catalog/product-detail/product-detail',
    product: {
      id: 549061646,
      name: 'SUNİ KÜRKLÜ KISA KABAN',
      state: 'visible',
      seo: { keyword: 'kisa-suni-kurk-kaban', seoProductId: '06318023' },
      detail: {
        reference: '06318023-I2026',
        displayReference: '6318/023',
        colors: colours.map((colour, index) => ({
          id: colour.id,
          productId: 553363800 + index,
          name: colour.name,
          reference: `C06318023${colour.id}000-I2026`,
          price: kurus(colour.price),
          ...(colour.price < 4290 ? { oldPrice: kurus(4290) } : {}),
          xmedia: [{ type: 'image', name: `06318023${colour.id}-e1`, url: photo(`06318023${colour.id}`) }],
          sizes: colour.sizes.map((size, i) => ({ availability: size.availability, id: i + 1, name: size.name, price: kurus(size.price), sku: 900 + i })),
        })),
      },
    },
  };
}

function card({ seoId, ref, name, colourId, colourName, price, sizes }) {
  return {
    identifier: { id: `${seoId}${colourId}`, displayReference: ref, reference: `C${seoId}${colourId}000-I2026` },
    name,
    seo: { seoProductId: seoId, discernProductId: Number(`${seoId}${colourId}`), keyword: 'kisa-suni-kurk-kaban' },
    color: { id: colourId, name: colourName },
    pricing: { price: { current: { value: kurus(price) } } },
    media: [{ asset: { type: 'image', url: photo(`${seoId}${colourId}`) } }],
    sizes: sizes.map((size) => ({ nomenclature: { name: size.name }, availability: size.availability, pricing: { price: { current: { value: kurus(size.price) } } } })),
  };
}
const grid = (cards) => ({ components: Object.fromEntries(cards.map((c) => [c.identifier.id, c])) });
const OUTAGE = Object.freeze({ down: () => respond(503, 'Service Unavailable'), blocked: () => respond(403, '<html>Access Denied</html>') });

function pageAnswer(world) {
  if (OUTAGE[world.page]) return OUTAGE[world.page]();
  if (world.page === 'gone' || world.coat === null) return respond(410, { viewName: 'catalog/search-products' });
  return respond(200, productPage(world.coat));
}

async function zaraAnswer(world, url) {
  const { pathname, searchParams } = new URL(url);
  if (!pathname.includes('/grids/search')) return pageAnswer(world);
  const isRefSearch = searchParams.get('query') === '6318/023';
  const mode = isRefSearch ? world.refSearch : world.similarSearch;
  if (OUTAGE[mode]) return OUTAGE[mode]();
  if (isRefSearch) return respond(200, grid(mode === 'empty' || world.coat === null ? [] : world.coat.map(asSimilar).map(card)));
  const coatCopies = world.coatInSimilarSearch && world.coat ? world.coat.map(asSimilar) : [];
  return respond(200, grid([...world.similar, ...coatCopies].map(card)));
}

// ---------------------------------------------------------------------------------------------
// The world: model + scripted Telegram + run loop with invariants

/** What every product colour and similar coat on Zara means for the alarms, per watch. */
function modelItems(world) {
  const items = [];
  const add = (watchId, key, wanted, item) => items.push({ watchId, key, wanted, atTarget: isAtTarget(item) });
  if (world.watchIds.has('hedef')) for (const colour of world.coat ?? []) add('hedef', `06318023:${colour.id}`, isWantedColour(colour), colour);
  if (world.watchIds.has('benzer')) {
    for (const coat of world.similar) add('benzer', `${coat.seoId}:${coat.colourId}`, coat.wanted, coat);
    if (world.coatInSimilarSearch) for (const colour of world.coat ?? []) add('benzer', `06318023:${colour.id}`, isWantedColour(colour), colour);
  }
  return items;
}

function withoutUndefined(value) {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, withoutUndefined(item)]));
  }
  return value;
}

function assertWellFormed(event, at) {
  assert.ok(typeof event.type === 'string' && event.type !== '', `${at}: an event without a type`);
  for (const field of ['title', 'message']) assert.ok(typeof event[field] === 'string' && event[field].trim() !== '', `${at}: ${event.type} without a ${field}`);
  assert.ok(Number.isInteger(event.priority) && event.priority >= 1 && event.priority <= 5, `${at}: ${event.type} has priority ${event.priority}`);
  assert.doesNotMatch(`${event.title}\n${event.message}`, /undefined|NaN|\[object |null TL/, `${at}: ${event.type} text has a hole`);
}

function assertDeliveryBookkeeping({ result, attempts }, at) {
  assert.equal(attempts.length, result.events.length, `${at}: every event goes to the notifier exactly once`);
  for (const event of result.events) assert.equal(attempts.filter((attempt) => attempt.event === event).length, 1, `${at}: ${event.type} sent twice or never`);
  const failed = attempts.filter((attempt) => !attempt.delivered).map((attempt) => attempt.event);
  assert.deepEqual(new Set(result.undelivered), new Set(failed), `${at}: "undelivered" lists exactly the failed sends`);
  const seen = new Set();
  for (const { event } of attempts.filter(({ event: e }) => e.watchId !== undefined)) {
    const id = `${event.type} ${event.watchId} ${event.offerKey ?? ''}`;
    assert.ok(!seen.has(id), `${at}: ${id} twice in one run`);
    seen.add(id);
  }
}

function assertHealthHonest({ result, attempts, verdict }, at) {
  const types = attempts.map((attempt) => attempt.event.type);
  if (types.includes('MONITOR_DOWN')) assert.ok(result.uncheckedWatches > 0, `${at}: MONITOR_DOWN in a run that checked every watch`);
  if (types.includes('MONITOR_RECOVERED')) assert.equal(result.uncheckedWatches, 0, `${at}: MONITOR_RECOVERED in a blind run`);
  if (verdict.ping === 'success') assert.equal(result.uncheckedWatches, 0, `${at}: a blind run is never proof of life`);
}

/** Alarms must match what is on Zara: none false, and a buyable wanted coat at target is never left unannounced. */
function assertAlarmsMatchZara(world, { result, attempts, now }, at) {
  const items = modelItems(world);
  const find = (event) => items.find((item) => item.watchId === event.watchId && item.key === event.offerKey);
  const wantedCoatOnZara = items.some((item) => item.watchId === 'hedef' && item.wanted);
  for (const { event } of attempts) {
    if (event.type === 'TARGET_HIT') assert.ok(find(event)?.atTarget && (find(event).wanted || event.watchId === 'hedef'), `${at}: false buy-now alarm "${event.title}"`);
    if (event.type === 'PRICE_DROP' && event.watchId === 'benzer') assert.ok(find(event)?.wanted, `${at}: price note on a coat that is not wanted`);
    if (event.type === 'LISTED' && event.priority === 5) assert.ok(wantedCoatOnZara, `${at}: ÜRÜN SATIŞTA while the wanted colour is not on Zara`);
    if (event.type === 'DELISTED') assert.ok(!wantedCoatOnZara, `${at}: DELISTED while the wanted colour is on Zara`);
  }
  const checked = (watchId) => result.nextState.watches?.[watchId]?.checkedAt === now;
  for (const item of items.filter((candidate) => candidate.wanted && checked(candidate.watchId))) {
    const id = `${item.watchId} ${item.key}`;
    if (!item.atTarget) {
      world.alerted.delete(id); // seen and not buyable at target: the next time it is, that is news again
      continue;
    }
    const hits = attempts.filter(({ event }) => event.type === 'TARGET_HIT' && event.watchId === item.watchId && event.offerKey === item.key);
    assert.ok(world.alerted.has(id) || hits.length > 0, `${at}: ${id} can be bought at target, yet no buy-now alarm was raised now or delivered before`);
    if (hits.some((hit) => hit.delivered)) world.alerted.add(id);
  }
}

function assertReminderPolicy(world, { attempts, now }, at) {
  for (const { event } of attempts.filter((attempt) => attempt.delivered)) {
    if (event.type === 'HEARTBEAT') {
      if (world.lastHeartbeat !== null) assert.ok(now - world.lastHeartbeat >= world.config.heartbeatHours * HOUR, `${at}: heartbeat twice in a day`);
      world.lastHeartbeat = now;
    }
    if (event.type !== 'TARGET_HIT') continue;
    const id = `${event.watchId} ${event.offerKey}`;
    const log = world.hitLog.get(id) ?? { lastAt: null, reminders: 0 };
    const isReminder = event.title.startsWith('HATIRLATMA: ');
    if (isReminder) {
      assert.ok(log.lastAt !== null && now - log.lastAt >= world.config.remindMinutes * MINUTE, `${at}: reminder sooner than remindMinutes after the last alarm`);
      assert.doesNotMatch(event.title, /BAŞKA RENK/, `${at}: another colour is worth one alert, never reminders`);
    }
    const reminders = isReminder ? log.reminders + 1 : 0;
    assert.ok(reminders <= world.config.maxReminders, `${at}: more than maxReminders reminders for ${id}`);
    world.hitLog.set(id, { lastAt: now, reminders });
  }
}

function assertRunInvariants(world, run) {
  const at = `minute ${run.minutes}`;
  assert.deepEqual(JSON.parse(JSON.stringify(run.result.nextState)), withoutUndefined(run.result.nextState), `${at}: the next state must survive a save and load`);
  for (const event of run.result.events) assertWellFormed(event, at);
  assertDeliveryBookkeeping(run, at);
  assertHealthHonest(run, at);
  if (world.checks.oracle) assertAlarmsMatchZara(world, run, at);
  assertReminderPolicy(world, run, at);
}

async function runOnce(world, client, minutes, { state = world.state } = {}) {
  const now = world.start + minutes * MINUTE;
  const attempts = [];
  const notifier = {
    hasRemoteChannel: true,
    send: async (event, options = {}) => {
      const withinQuota = world.telegramQuota === null || attempts.filter((attempt) => attempt.delivered).length < world.telegramQuota;
      const delivered = world.telegram === 'up' && !world.failingTypes.includes(event.type) && withinQuota;
      attempts.push({ event, delivered, remoteOnly: options.remoteOnly === true });
      return { delivered, failed: delivered ? [] : ['telegram'] };
    },
  };
  let result;
  try {
    result = await runCheck({ config: world.config, state, client, notifier, logger: SILENT, now });
  } catch (error) {
    assert.fail(`runCheck threw at minute ${minutes}: ${error.stack}`);
  }
  const verdict = judgeRun(result, { saveFailed: false, failureThreshold: world.config.failureThreshold });
  const run = { minutes, now, result, verdict, attempts, sent: attempts.filter((attempt) => attempt.delivered).map((attempt) => attempt.event) };
  if (world.checks.invariants) assertRunInvariants(world, run);
  world.runs.push(run);
  world.state = JSON.parse(JSON.stringify(result.nextState)); // what the next run loads from the cache
  return run;
}

function createWorld({ config = CONFIG, start = MIDNIGHT, state = { watches: {}, health: { lastHeartbeatAt: start - 2 * HOUR } } } = {}) {
  const world = {
    config,
    start,
    state,
    coat: null, // colours of the watched coat on Zara; null = not on Zara
    similar: [...BACKGROUND],
    coatInSimilarSearch: false,
    page: 'up', // 'up' | 'gone' | 'down' | 'blocked'
    refSearch: 'up', // 'up' | 'empty' | 'down' | 'blocked'
    similarSearch: 'up',
    telegram: 'up',
    failingTypes: [],
    telegramQuota: null, // messages Telegram accepts per run (a rate limit); null = no limit
    checks: { invariants: true, oracle: true },
    watchIds: new Set(config.watches.map((watch) => watch.id)),
    runs: [],
    alerted: new Set(),
    hitLog: new Map(),
    lastHeartbeat: null,
  };
  const client = createZaraClient({ store: config.store, fetchImpl: (url) => zaraAnswer(world, url), retryDelayMs: 0 });
  world.run = (minutes, options) => runOnce(world, client, minutes, options);
  world.runEvery = async (from, to, step) => {
    const runs = [];
    for (let minute = from; minute <= to; minute += step) runs.push(await world.run(minute));
    return runs;
  };
  world.zaraDown = (mode = 'down') => Object.assign(world, { page: mode, refSearch: mode, similarSearch: mode });
  world.zaraUp = () => Object.assign(world, { page: 'up', refSearch: 'up', similarSearch: 'up' });
  world.clearLog = () => {
    world.runs = [];
  };
  world.sent = (type) => world.runs.flatMap((run) => run.sent.filter((event) => type === undefined || event.type === type).map((event) => ({ ...event, at: run.minutes })));
  world.sentTypes = () => world.sent().map((event) => event.type);
  world.runAt = (minutes) => world.runs.find((run) => run.minutes === minutes);
  return world;
}

/** A world in which the coat has been watched for a while (one earlier run), with that run's messages cleared. */
async function watchedWorld(coat, { at = -10, ...options } = {}) {
  const world = createWorld(options);
  world.coat = coat;
  await world.run(at);
  world.clearLog();
  return world;
}

const isReminder = (event) => event.title.startsWith('HATIRLATMA: ');
const typesAt = (world, minutes) => world.runAt(minutes).sent.map((event) => event.type);

// ---------------------------------------------------------------------------------------------

describe('sale night: the price falls through the target', () => {
  test('4.290 -> 1.290 -> 790 TL from 00:00: one price note, then exactly one buy-now alarm when it crosses 800 TL', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(1290)];
    await world.run(0);
    world.coat = [brown(790)];
    await world.runEvery(2, 28, 2);

    assert.deepEqual(world.sentTypes(), ['PRICE_DROP', 'TARGET_HIT']);
    const [drop, hit] = world.sent();
    assert.match(drop.title, /4\.290 TL -> 1\.290 TL/);
    assert.equal(drop.priority, 4);
    assert.equal(hit.at, 2);
    assert.equal(hit.title, 'HEDEF FİYAT! 790 TL - SUNİ KÜRKLÜ KISA KABAN');
    assert.equal(hit.priority, 5);
    assert.equal(hit.opensPage, true);
    assert.match(hit.message, /Alınabilir beden: XS, S, M, L, XL/);
    assert.equal(hit.imageUrl, 'https://static.zara.net/photos/06318023700-e1.jpg?w=750');
  });

  test('reminders every 30 minutes, 8 at most, then silence: through the 1-minute midnight job and the 2-minute season job', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    await world.runEvery(0, 25, 1);
    await world.runEvery(26, 600, 2);

    const hits = world.sent('TARGET_HIT');
    assert.deepEqual(hits.map((hit) => hit.at), [0, 30, 60, 90, 120, 150, 180, 210, 240]);
    assert.ok(!isReminder(hits[0]));
    assert.ok(hits.slice(1).every((hit) => hit.title === 'HATIRLATMA: HEDEF FİYAT! 790 TL - SUNİ KÜRKLÜ KISA KABAN' && hit.priority === 5 && hit.opensPage === false));
    assert.deepEqual(world.sentTypes().filter((type) => type !== 'TARGET_HIT'), []);
  });

  test('reminders stop the moment it sells out; a restock at target rings a fresh alarm at once', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    await world.runEvery(0, 35, 5);
    world.coat = [brown(790, every('out_of_stock'))];
    await world.runEvery(40, 160, 5);
    world.coat = [brown(790, onlyInStock('XL'))];
    await world.runEvery(165, 200, 5);

    const hits = world.sent('TARGET_HIT');
    assert.deepEqual(hits.map((hit) => hit.at), [0, 30, 165, 195]);
    assert.ok(!isReminder(hits[2]), 'the restock is news, not a reminder');
    assert.match(hits[2].message, /Alınabilir beden: XL$/m);
    assert.deepEqual(world.sentTypes().filter((type) => type !== 'TARGET_HIT'), []);
  });

  test('reminders stop when the price goes back up; a second markdown rings a fresh alarm', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    await world.runEvery(0, 25, 5);
    world.coat = [brown(1290)];
    await world.runEvery(30, 90, 5);
    world.coat = [brown(790)];
    await world.run(95);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['TARGET_HIT', 0], ['TARGET_HIT', 95]]);
    assert.ok(!isReminder(world.sent()[1]));
  });

  test('a deeper cut after the alarm does not ring again; the next reminder names the new price', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    await world.run(0);
    world.coat = [brown(690)];
    await world.runEvery(5, 30, 5);

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => [hit.at, hit.title]), [
      [0, 'HEDEF FİYAT! 790 TL - SUNİ KÜRKLÜ KISA KABAN'],
      [30, 'HATIRLATMA: HEDEF FİYAT! 690 TL - SUNİ KÜRKLÜ KISA KABAN'],
    ]);
  });

  test('exactly 800 TL rings; 800,01 TL is only a price note', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(800.01)];
    await world.run(0);
    world.coat = [brown(800)];
    await world.run(5);

    assert.deepEqual(world.sentTypes(), ['PRICE_DROP', 'TARGET_HIT']);
    assert.match(world.sent()[0].title, /800,01 TL/);
    assert.match(world.sent()[1].title, /^HEDEF FİYAT! 800 TL/);
  });
});

describe('size-level stock', () => {
  test('only XL can be bought at target: the alarm names XL alone', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790, onlyInStock('XL'))];
    await world.run(0);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT']);
    assert.match(world.sent()[0].message, /Alınabilir beden: XL$/m);
  });

  test('XL sells out while S comes back in the same run: a fresh alarm for S, not a reminder', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790, onlyInStock('XL'))];
    await world.run(0);
    world.coat = [brown(790, onlyInStock('S'))];
    await world.run(5);

    const hits = world.sent('TARGET_HIT');
    assert.equal(hits.length, 2);
    assert.ok(!isReminder(hits[1]));
    assert.match(hits[1].message, /Alınabilir beden: S$/m);
  });

  test('every size "coming soon" or "back soon" at 590 TL is no buy-now alarm; the run one arrives in stock rings it', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(590, every('coming_soon'))];
    await world.runEvery(0, 30, 5);
    world.coat = [brown(590, every('back_soon'))];
    await world.run(35);
    world.coat = [brown(590, { ...every('coming_soon'), M: 'low_on_stock' })];
    await world.run(40);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['PRICE_DROP', 0], ['TARGET_HIT', 40]]);
    assert.match(world.sent()[1].message, /Alınabilir beden: M$/m);
  });

  test('one size priced below target while the colour headline is above: the alarm names that size at its own price', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(1290, { S: { price: 790 } })];
    await world.run(0);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT']);
    assert.match(world.sent()[0].title, /^HEDEF FİYAT! 790 TL/);
    assert.match(world.sent()[0].message, /Alınabilir beden: S$/m);
  });

  test('a headline of 790 TL with only a 1.290 TL size in stock is a price note, never a buy-now alarm', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790, { ...every('out_of_stock'), L: { availability: 'in_stock', price: 1290 } })];
    await world.runEvery(0, 60, 5);

    assert.deepEqual(world.sentTypes(), ['PRICE_DROP']);
  });
});

describe('the listing comes and goes', () => {
  test('relisted at full price rings ÜRÜN SATIŞTA once at max priority; its sale later rings the buy-now alarm', async () => {
    const world = await watchedWorld(null);

    world.coat = [brown(4290)];
    await world.runEvery(0, 20, 5);
    world.coat = [brown(790)];
    await world.run(25);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at, event.priority]), [['LISTED', 0, 5], ['TARGET_HIT', 25, 5]]);
    assert.equal(world.sent()[0].title, 'ÜRÜN SATIŞTA: Suni Kürklü Kısa Kaban 6318/023');
    assert.equal(world.sent()[0].opensPage, true);
  });

  test('the product page alone saying "gone" for a run while the search still shows the coat changes nothing', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.page = 'gone';
    await world.run(0);
    world.page = 'up';
    await world.runEvery(5, 15, 5);

    assert.deepEqual(world.sentTypes(), []);
    assert.ok(world.runs.every((run) => run.result.nextState.watches.hedef.listed === true));
  });

  test('the reference search alone coming back empty for a run while the page shows the coat changes nothing', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.refSearch = 'empty';
    await world.run(0);
    world.refSearch = 'up';
    await world.runEvery(5, 15, 5);

    assert.deepEqual(world.sentTypes(), []);
  });

  test('every source failing for one run during a listing: no DELISTED, and no second ÜRÜN SATIŞTA afterwards', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.zaraDown();
    await world.run(0);
    world.zaraUp();
    await world.runEvery(5, 15, 5);

    assert.deepEqual(world.sentTypes(), []);
  });

  test('the coat vanishing from both sources for one run is reported once, quietly; its return rings once and repeats no buy-now alarm', async () => {
    const world = await watchedWorld([brown(790)]);

    world.coat = null;
    await world.run(0);
    world.coat = [brown(790)];
    await world.runEvery(5, 15, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at, event.priority]), [['DELISTED', 0, 2], ['LISTED', 5, 5]]);
  });

  test('gone for good: one DELISTED, a day of silence but for the heartbeat, and a return after that rings afresh', async () => {
    const world = await watchedWorld([brown(790)]);

    world.coat = null;
    await world.runEvery(0, 24 * 60, 10);
    world.coat = [brown(790)];
    await world.run(24 * 60 + 10);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['DELISTED', 0], ['HEARTBEAT', 1320], ['LISTED', 1450], ['TARGET_HIT', 1450]]);
    assert.match(world.sent()[1].message, /listede yok/);
    assert.ok(!isReminder(world.sent()[3]), 'a day later the sale is news again');
  });
});

describe('other colours of the watched coat', () => {
  test('the coat in black at 700 TL: no ÜRÜN SATIŞTA, one BAŞKA RENK alert, no reminders for hours', async () => {
    const world = await watchedWorld(null);

    world.coat = [black(700)];
    await world.runEvery(0, 300, 5);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT']);
    const [hit] = world.sent();
    assert.equal(hit.title, 'BAŞKA RENK, HEDEF FİYAT! 700 TL - SUNİ KÜRKLÜ KISA KABAN');
    assert.equal(hit.priority, 4);
    assert.equal(hit.opensPage, false);
    assert.equal(hit.offerKey, BLACK_KEY);
    assert.equal(world.state.watches.hedef.listed, false);
  });

  test('black at full price earns one calm note, its sale one BAŞKA RENK alert; brown arriving later rings ÜRÜN SATIŞTA and its own sale the max alarm with reminders', async () => {
    const world = await watchedWorld(null);

    world.coat = [black(3690)];
    await world.runEvery(0, 60, 5);
    world.coat = [black(700)];
    await world.runEvery(65, 120, 5);
    world.coat = [black(700), brown(4290)];
    await world.run(125);
    world.coat = [black(700), brown(790)];
    await world.runEvery(130, 160, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at, event.priority]), [
      ['OTHER_COLOUR', 0, 3],
      ['TARGET_HIT', 65, 4],
      ['LISTED', 125, 5],
      ['TARGET_HIT', 130, 5],
      ['TARGET_HIT', 160, 5],
    ]);
    assert.match(world.sent()[1].title, /^BAŞKA RENK, /);
    assert.equal(world.sent()[3].title, 'HEDEF FİYAT! 790 TL - SUNİ KÜRKLÜ KISA KABAN');
    assert.ok(isReminder(world.sent()[4]));
  });
});

describe('the wanted colour renamed', () => {
  test('Zara renaming the wanted colour mid-sale (same colour code 700) neither flaps the listing nor demotes the alarm', async () => {
    const world = await watchedWorld([brown(4290)]);
    const espresso = (price) => ({ ...brown(price), name: 'Espresso' });

    world.coat = [espresso(4290)];
    await world.runEvery(0, 10, 5);
    world.coat = [espresso(790)];
    await world.run(15);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at, event.priority]), [['TARGET_HIT', 15, 5]]);
    assert.doesNotMatch(world.sent()[0].title, /BAŞKA RENK/);
  });
});

describe('price flapping', () => {
  test('a price that bounces between 1.290 and 1.190 TL every run reports the drop once, not every other run', async () => {
    // The search is down, so the page alone speaks, served by two CDN edges with different prices.
    const world = await watchedWorld([brown(1290)]);
    world.refSearch = 'down';

    for (let minute = 0; minute <= 55; minute += 5) {
      world.coat = [brown(minute % 10 === 0 ? 1190 : 1290)];
      await world.run(minute);
    }

    assert.equal(world.sent('PRICE_DROP').length, 1, 'six "Fiyat düştü" notes in an hour is spam');
  });

  test('a price rise says nothing; a fall below every earlier price is reported once', async () => {
    const world = await watchedWorld([brown(1290)]);

    world.coat = [brown(1490)];
    await world.run(0);
    world.coat = [brown(1190)];
    await world.runEvery(5, 30, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['PRICE_DROP', 5]]);
    assert.match(world.sent()[0].title, /-> 1\.190 TL/);
  });
});

describe('Telegram failures', () => {
  test('a buy-now alarm lost while Telegram is down is retried every run, phone only, until it arrives; never doubled; pings: 1 loss success, 2 fail, delivery resets', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    world.telegram = 'down';
    await world.runEvery(0, 15, 5);
    world.telegram = 'up';
    await world.runEvery(20, 50, 5);

    const attempts = world.runs.flatMap((run) => run.attempts.filter((attempt) => attempt.event.type === 'TARGET_HIT').map((attempt) => [run.minutes, attempt.delivered, attempt.remoteOnly]));
    assert.deepEqual(attempts, [[0, false, false], [5, false, true], [10, false, true], [15, false, true], [20, true, true], [50, true, false]]);
    assert.ok(!isReminder(world.sent('TARGET_HIT')[0]));
    assert.deepEqual(world.runs.map((run) => run.verdict.ping), ['success', 'fail', 'fail', 'fail', 'success', 'success', 'success', 'success', 'success', 'success', 'success']);
    assert.equal(world.runAt(20).result.nextState.health.consecutiveLostRuns, 0);
  });

  test('ÜRÜN SATIŞTA lost alone is retried alone; the buy-now alarm that did arrive is not repeated', async () => {
    const world = await watchedWorld(null);

    world.coat = [brown(790)];
    world.failingTypes = ['LISTED'];
    await world.run(0);
    world.failingTypes = [];
    await world.runEvery(5, 25, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['TARGET_HIT', 0], ['LISTED', 5]]);
  });

  test('a reminder lost to Telegram goes out at the next run, and the series still ends at 8 reminders', async () => {
    const world = await watchedWorld([brown(4290)]);
    world.coat = [brown(790)];

    for (let minute = 0; minute <= 400; minute += 5) {
      world.telegram = minute === 30 ? 'down' : 'up';
      await world.run(minute);
    }

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => hit.at), [0, 35, 65, 95, 125, 155, 185, 215, 245]);
  });

  test('a burst cut short by a Telegram rate limit: the rest arrive in the next runs, each alarm exactly once', async () => {
    const world = await watchedWorld(null);
    const atTarget = Array.from({ length: 20 }, (_, i) => similarCoat(400 + i, 750));
    world.similar = [...BACKGROUND, ...atTarget];
    world.telegramQuota = 8;

    await world.runEvery(0, 20, 5);

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => hit.offerKey).sort(), atTarget.map((coat) => `${coat.seoId}:700`).sort());
    assert.deepEqual(world.runs.map((run) => run.sent.length), [8, 8, 4, 0, 0]);
  });

  test('a lost first heartbeat and a lost gap note are retried until they arrive, and never count as a lost alarm', async () => {
    const world = createWorld({ state: {} });

    world.telegram = 'down';
    await world.runEvery(0, 10, 5);
    world.telegram = 'up';
    await world.runEvery(15, 20, 5);
    world.telegram = 'down';
    await world.run(215);
    world.telegram = 'up';
    await world.runEvery(220, 225, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['HEARTBEAT', 15], ['MONITOR_GAP', 220]]);
    assert.match(world.sent()[0].title, /kuruldu/);
    assert.match(world.sent()[1].title, /3 saat/);
    assert.ok(world.runs.every((run) => run.result.nextState.health.consecutiveLostRuns === 0 && run.verdict.ping === 'success'));
  });

  test('a lost DELISTED note and a lost recovery note are retried once Telegram is back, and never count as a lost alarm', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = null;
    world.telegram = 'down';
    await world.run(0);
    world.telegram = 'up';
    await world.run(5);
    world.zaraDown();
    await world.runEvery(10, 20, 5);
    world.zaraUp();
    world.telegram = 'down';
    await world.run(25);
    world.telegram = 'up';
    await world.runEvery(30, 35, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['DELISTED', 5], ['MONITOR_DOWN', 20], ['MONITOR_RECOVERED', 30]]);
    assert.equal(world.runAt(0).verdict.ping, 'success');
    assert.equal(world.runAt(25).verdict.ping, 'success');
    assert.ok(world.runs.every((run) => run.result.nextState.health.consecutiveLostRuns === 0));
  });

  test('MONITOR_DOWN lost to a dead Telegram is retried every run, counts as a lost alarm, and arrives once Telegram is back', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.zaraDown();
    world.telegram = 'down';
    await world.runEvery(0, 15, 5);
    world.telegram = 'up';
    await world.runEvery(20, 25, 5);
    world.zaraUp();
    await world.runEvery(30, 35, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['MONITOR_DOWN', 20], ['MONITOR_RECOVERED', 30]]);
    assert.deepEqual(world.runs.map((run) => run.verdict.ping), ['skip', 'skip', 'skip', 'fail', 'skip', 'skip', 'success', 'success']);
  });

  test('a run that cannot see Zara does not wipe the count of runs that lost an alarm', async () => {
    const world = await watchedWorld([brown(4290)]);
    world.coat = [brown(790)];
    world.telegram = 'down';

    for (let minute = 0; minute <= 60; minute += 5) {
      if (minute % 10 === 0) world.zaraUp();
      else world.zaraDown();
      await world.run(minute);
    }

    assert.equal(world.runAt(10).verdict.ping, 'fail', 'the buy-now alarm failed at 0 and at 10; the blind run at 5 proved nothing');
    assert.ok(world.runs.filter((run) => run.minutes >= 10 && run.minutes % 10 === 0).every((run) => run.verdict.ping === 'fail'));
  });

  test('a price note lost in the run the coat sells out does not swallow the alarm when it is back in stock at target', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    await world.run(0);
    world.coat = [brown(690, every('out_of_stock'))];
    world.telegram = 'down';
    await world.run(5);
    world.coat = [brown(690)];
    world.telegram = 'up';
    await world.run(10);

    assert.deepEqual(typesAt(world, 10), ['TARGET_HIT'], 'the restock at 690 TL is news: it must ring now, not at the next reminder (or never, once reminders are used up)');
  });
});

describe('Zara unreachable', () => {
  for (const outage of [1, 2, 3, 12, 50]) {
    const downs = Array.from({ length: outage }, (_, index) => index + 1).filter((run) => run === 3 || run % 36 === 0);
    test(`for ${outage} run(s): MONITOR_DOWN ${downs.length}x, ping "skip" while blind, MONITOR_RECOVERED ${outage >= 3 ? 'once' : 'never'}, nothing else`, async () => {
      const world = await watchedWorld([brown(4290)]);

      world.zaraDown();
      await world.runEvery(0, (outage - 1) * 5, 5);
      world.zaraUp();
      await world.runEvery(outage * 5, outage * 5 + 10, 5);

      const expected = [...downs.map((run) => ['MONITOR_DOWN', (run - 1) * 5]), ...(outage >= 3 ? [['MONITOR_RECOVERED', outage * 5]] : [])];
      assert.deepEqual(world.sent().map((event) => [event.type, event.at]), expected);
      assert.deepEqual(world.runs.map((run) => run.verdict.ping), [...Array(outage).fill('skip'), 'success', 'success', 'success']);
      assert.deepEqual(world.runs.map((run) => run.verdict.down), world.runs.map((_, index) => index >= 2 && index < outage));
    });
  }

  test('down exactly while the sale starts: the first run that sees Zara again rings the buy-now alarm with the recovery note', async () => {
    const world = await watchedWorld([brown(4290)], { at: -12 });

    world.zaraDown();
    await world.runEvery(-10, -2, 2);
    world.coat = [brown(790)];
    await world.runEvery(0, 10, 2);
    world.zaraUp();
    await world.run(12);

    assert.deepEqual(typesAt(world, 12), ['TARGET_HIT', 'MONITOR_RECOVERED']);
    assert.ok(!isReminder(world.runAt(12).sent[0]));
  });

  test('Zara answering only every other run during the sale loses no alarm and never cries DOWN', async () => {
    const world = await watchedWorld([brown(4290)]);
    world.coat = [brown(790)];

    for (let minute = 0; minute <= 60; minute += 5) {
      if (minute % 10 === 0) world.zaraUp();
      else world.zaraDown();
      await world.run(minute);
    }

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['TARGET_HIT', 0], ['TARGET_HIT', 30], ['TARGET_HIT', 60]]);
  });

  test('recovering on one source counts as recovered: the watch is checked again', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.zaraDown();
    await world.runEvery(0, 10, 5);
    Object.assign(world, { page: 'up', similarSearch: 'up' });
    await world.run(15);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['MONITOR_DOWN', 10], ['MONITOR_RECOVERED', 15]]);
    assert.equal(world.runAt(15).verdict.ping, 'success');
  });
});

describe('one source failing while the other works', () => {
  const variants = [
    ['the product page down (HTTP 503)', (world) => Object.assign(world, { page: 'down' })],
    ['the product page blocked (HTTP 403)', (world) => Object.assign(world, { page: 'blocked' })],
    ['the reference search down (HTTP 503)', (world) => Object.assign(world, { refSearch: 'down' })],
  ];
  for (const [name, breakSource] of variants) {
    test(`${name} during the sale: the hit is still found, every run proves life, one MONITOR_DEGRADED after 12 runs, never DOWN`, async () => {
      const world = await watchedWorld([brown(4290)]);
      breakSource(world);

      world.coat = [brown(790)];
      await world.runEvery(0, 75, 5);

      assert.equal(world.runAt(0).sent[0]?.type, 'TARGET_HIT');
      assert.deepEqual(world.sent('MONITOR_DEGRADED').map((event) => event.at), [55]);
      assert.deepEqual(world.sent('MONITOR_DOWN'), []);
      assert.ok(world.runs.every((run) => run.verdict.ping === 'success' && run.verdict.degraded));
    });
  }

  test('a degraded spell that clears and comes back is reported again only after another 12 runs', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.page = 'down';
    await world.runEvery(0, 55, 5);
    world.page = 'up';
    await world.run(60);
    world.page = 'down';
    await world.runEvery(65, 130, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['MONITOR_DEGRADED', 55], ['MONITOR_DEGRADED', 120]]);
  });

  for (const [name, breakSource] of [variants[1], variants[2]]) {
    test(`with the coat off Zara, ${name} is a degraded check, not an outage: no MONITOR_DOWN, still proof of life`, async () => {
      const world = await watchedWorld(null);
      breakSource(world);

      await world.runEvery(0, 75, 5);

      assert.deepEqual(world.sent('MONITOR_DOWN'), [], 'the working source still watches for the coat\'s return: "Bu sürede indirim kaçabilir" is false');
      assert.ok(world.runs.every((run) => run.verdict.ping === 'success'));
      assert.deepEqual(world.sent('MONITOR_DEGRADED').map((event) => event.at), [55]);
    });
  }

  test('the similar-coats search failing alone: the coat is still watched and alarmed, and no outage note blames the coat\'s watch', async () => {
    const world = await watchedWorld([brown(4290)]);
    world.similarSearch = 'down';

    await world.runEvery(0, 10, 5);
    world.coat = [brown(790)];
    await world.run(15);

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => [hit.at, hit.priority]), [[15, 5]]);
    for (const down of world.sent('MONITOR_DOWN')) assert.doesNotMatch(down.message, /6318\/023/);
  });

  test('with the product page blocked, the coat\'s return is still caught by the reference search alone', async () => {
    const world = await watchedWorld(null);
    world.page = 'blocked';

    await world.runEvery(0, 20, 5);
    world.coat = [brown(4290)];
    await world.run(25);
    world.coat = [brown(790)];
    await world.run(30);

    assert.deepEqual(world.sent('LISTED').map((event) => [event.at, event.priority]), [[25, 5]]);
    assert.deepEqual(world.sent('TARGET_HIT').map((event) => event.at), [30]);
  });
});

describe('time', () => {
  test('a 2-hour pause between runs is reported once ("2 saat"); the normal rhythm after it says nothing', async () => {
    const world = await watchedWorld([brown(4290)], { at: -5 });

    await world.run(115);
    await world.runEvery(120, 130, 5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['MONITOR_GAP', 115]]);
    assert.equal(world.sent()[0].title, 'Zara takip 2 saat çalışmadı');
  });

  test('a pause that hides the start of the sale: the first run back brings the buy-now alarm and the gap note', async () => {
    const world = await watchedWorld([brown(4290)], { at: -30 });

    world.coat = [brown(790)];
    await world.run(90);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT', 'MONITOR_GAP']);
  });

  test('the clock stepping back a few minutes repeats nothing, loses nothing and raises no gap', async () => {
    const world = await watchedWorld([brown(4290)]);

    world.coat = [brown(790)];
    for (const minute of [0, 2, -1, 1, 4, 3, 6]) await world.run(minute);
    await world.runEvery(8, 40, 2);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at]), [['TARGET_HIT', 0], ['TARGET_HIT', 30]]);
  });

  test('two runs with the same timestamp send nothing twice', async () => {
    const world = await watchedWorld([brown(4290)], { state: {} });
    await world.run(-10);
    world.coat = [brown(790)];
    await world.run(0);
    await world.run(0);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT']);
  });

  test('a state saved by a much older version keeps working: at most one repeat of its old alarm, then the normal policy', async () => {
    const old = { watches: { hedef: { listed: true, checkedAt: MIDNIGHT - 5 * MINUTE, offers: { [COAT_KEY]: { price: 790, hit: true } } } }, health: { consecutiveFailures: 0, alerted: false } };
    const world = createWorld({ state: old });
    world.alerted.add(`hedef ${COAT_KEY}`); // the old state says this alarm already went out
    world.coat = [brown(790)];

    await world.runEvery(0, 25, 5);
    await world.runEvery(30, 120, 5);

    assert.ok(world.sent('TARGET_HIT').filter((hit) => hit.at < 30).length <= 1);
    assert.deepEqual(world.sent('HEARTBEAT').map((event) => event.at), [0]);
    assert.deepEqual(world.sentTypes().filter((type) => !['TARGET_HIT', 'HEARTBEAT'].includes(type)), []);
  });

  for (const [price, expected] of [[4290, ['LISTED', 'HEARTBEAT']], [790, ['LISTED', 'TARGET_HIT', 'HEARTBEAT']]]) {
    test(`an empty {} state with the coat at ${price} TL starts calmly (setup heartbeat, calm first sight), yet a sale still rings`, async () => {
      const world = createWorld({ state: {} });
      world.coat = [brown(price)];

      await world.run(0);

      assert.deepEqual(world.sentTypes(), expected);
      assert.equal(world.sent()[0].priority, 3, 'a lost state is no relisting alarm');
      assert.match(world.sent('HEARTBEAT')[0].title, /kuruldu/);
    });
  }

  test('a null state is treated as empty instead of throwing', async () => {
    const world = createWorld({ state: null });
    world.coat = [brown(790)];

    await world.run(0);

    assert.deepEqual(world.sentTypes(), ['LISTED', 'TARGET_HIT', 'HEARTBEAT']);
  });

  test('a saved watch with null offers or a null offer record starts afresh instead of crashing every run', async () => {
    const broken = [
      { listed: true, offers: null },
      { listed: true, offers: { [COAT_KEY]: null } },
    ];
    for (const hedef of broken) {
      const world = createWorld({ state: { watches: { hedef }, health: { lastHeartbeatAt: MIDNIGHT } } });
      world.coat = [brown(1290)];

      await world.run(0);
      world.coat = null;
      await world.run(5);

      assert.equal(world.runs.length, 2);
    }
  });
});

describe('the similar-coats search', () => {
  test('a new similar coat that appears already below target rings at once, at max priority', async () => {
    const world = await watchedWorld(null);

    world.similar = [...BACKGROUND, similarCoat(10, 750)];
    await world.runEvery(0, 25, 5);

    assert.deepEqual(world.sentTypes(), ['TARGET_HIT']);
    const [hit] = world.sent();
    assert.deepEqual([hit.watchId, hit.offerKey, hit.priority, hit.title], ['benzer', '70000010:700', 5, 'HEDEF FİYAT! 750 TL - KISA SUNİ KÜRK KABAN']);
  });

  test('a similar coat above target arrives silently; its later drop is a calm price note', async () => {
    const world = await watchedWorld(null);

    world.similar = [...BACKGROUND, similarCoat(11, 1490)];
    await world.run(0);
    world.similar = [...BACKGROUND, similarCoat(11, 1190)];
    await world.run(5);

    assert.deepEqual(world.sent().map((event) => [event.type, event.at, event.priority]), [['PRICE_DROP', 5, 3]]);
  });

  test('a similar coat missing for one run does not ring again on its return; after more than an hour away it rings afresh', async () => {
    const world = await watchedWorld(null);
    const at = (minute) => (minute === 5 || (minute >= 15 && minute <= 90) ? BACKGROUND : [...BACKGROUND, similarCoat(12, 750)]);

    for (let minute = 0; minute <= 95; minute += 5) {
      world.similar = at(minute);
      await world.run(minute);
    }

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => [hit.at, isReminder(hit)]), [[0, false], [95, false]]);
  });

  test('50 similar coats at once: each one at target rings exactly once, the others stay quiet, the next run is silent', async () => {
    const world = await watchedWorld(null);
    const atTarget = Array.from({ length: 20 }, (_, i) => similarCoat(100 + i, 750));
    const above = Array.from({ length: 30 }, (_, i) => similarCoat(200 + i, 1500));
    const unwanted = [similarCoat(300, 100, { name: 'KISA SUNİ KÜRK YAKALI KABAN', wanted: false }), similarCoat(301, 100, { colourId: '800', colourName: 'Siyah', wanted: false })];

    world.similar = [...BACKGROUND, ...atTarget, ...above, ...unwanted];
    await world.run(0);
    await world.run(5);
    await world.run(30);

    const keys = (minute) => world.runAt(minute).sent.map((event) => `${event.type} ${event.offerKey}`).sort();
    assert.deepEqual(keys(0), atTarget.map((coat) => `TARGET_HIT ${coat.seoId}:700`).sort());
    assert.deepEqual(keys(5), []);
    assert.equal(world.runAt(30).sent.filter(isReminder).length, 20);
  });

  test('the watched coat also showing up in the similar-coats search rings one buy-now alarm, not two', async () => {
    const world = await watchedWorld([brown(4290)]);
    world.coatInSimilarSearch = true;
    world.checks.oracle = false;

    world.coat = [brown(790)];
    await world.run(0);

    assert.equal(world.sent('TARGET_HIT').filter((hit) => hit.offerKey === COAT_KEY).length, 1);
  });
});

describe('state restored late by the cache', () => {
  test('a state from one run too early repeats that run\'s alarm at most once, then settles', async () => {
    const world = await watchedWorld([brown(4290)]);
    const beforeTheSale = world.state;

    world.coat = [brown(790)];
    await world.run(0);
    await world.run(5, { state: beforeTheSale });
    await world.runEvery(10, 30, 5);

    assert.deepEqual(world.sent('TARGET_HIT').map((hit) => hit.at), [0, 5]);
  });
});

describe('chaos: long seeded timelines', () => {
  function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const PRICES = [4290, 1290, 999, 820, 800.01, 800, 790, 650];
  const STOCKS = [undefined, undefined, onlyInStock('XL'), onlyInStock('S'), every('out_of_stock'), every('coming_soon'), { S: { price: 790 } }, { XL: 'low_on_stock' }];
  const STEPS = [1, 2, 2, 2, 5, 5, 5, 5, 0, -2, 130];

  for (const seed of [1, 7, 2026]) {
    test(`seed ${seed}: prices, stock, colours, outages, Telegram and an irregular clock never break an invariant`, async () => {
      const random = seededRandom(seed);
      const pick = (list) => list[Math.floor(random() * list.length)];
      const world = createWorld({ state: {} });
      let minute = 0;

      for (let step = 0; step < 300; step += 1) {
        if (random() < 0.2) {
          const colours = random() < 0.1 ? [] : [brown(pick(PRICES), pick(STOCKS))];
          if (random() < 0.3) colours.push(black(pick(PRICES), pick(STOCKS)));
          world.coat = colours.length === 0 || random() < 0.1 ? null : colours;
        }
        if (random() < 0.08) world.page = pick(['up', 'up', 'down', 'blocked']);
        if (random() < 0.08) world.refSearch = pick(['up', 'up', 'down']);
        if (random() < 0.04) world.similarSearch = pick(['up', 'up', 'up', 'down']);
        if (random() < 0.1) world.telegram = pick(['up', 'up', 'down']);
        if (random() < 0.08) world.similar = [...BACKGROUND, ...Array.from({ length: Math.floor(random() * 4) }, (_, i) => similarCoat(20 + i, pick(PRICES), { stock: pick(STOCKS) }))];
        minute += pick(STEPS);
        await world.run(minute);
      }

      assert.ok(world.sent('TARGET_HIT').length > 0, 'the timeline did reach the target at least once');
    });
  }
});
