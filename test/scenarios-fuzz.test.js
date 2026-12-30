// Randomized invariant tests for the whole check cycle, with the real config.json. Seeded timelines of
// Zara answers (product removed, listed in brown or another colour at random prices and stock, blocked,
// broken, down), similar-coat searches, Telegram outages and clock steps run through runCheck. After
// every run the result is checked against an oracle that reads only what Zara showed in that run:
// no missed alarm, no false alarm, no spam, an honest dead-man switch ping, and no "gone" or "back"
// claim without evidence. A violation names its seed and run: the same seed replays the same timeline.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { judgeRun, runCheck } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { createZaraClient } from '../src/zara-client.js';
import { fixture, jsonResponse, silentLogger } from './helpers.js';

const MINUTE = 60_000;
const START = 1_800_000_000_000;
const REAL_CONFIG = validateConfig(JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8')));
// The simulated Zara knows one product and one search, and its oracle wants every size: "any discount"
// watches and size filters have their own tests.
const CONFIG = { ...REAL_CONFIG, watches: REAL_CONFIG.watches.filter((watch) => !watch.anyDiscount).map((watch) => ({ ...watch, sizes: [] })) };
const PRODUCT = CONFIG.watches.find((watch) => watch.type === 'product');
const SEARCH = CONFIG.watches.find((watch) => watch.type === 'search');
const TARGET = PRODUCT.targetPrice;
// evaluate.js: an offer unseen this long in complete runs is forgotten, and its return alerts afresh.
const FORGET_AFTER_MS = 60 * MINUTE;
// check.js and the README: losing these costs nothing (retried, nothing urgent); losing any other alert matters.
const ROUTINE_TYPES = new Set(['HEARTBEAT', 'MONITOR_RECOVERED', 'MONITOR_GAP', 'MONITOR_DEGRADED', 'DELISTED']);
const EVENT_TYPES = ['TARGET_HIT', 'LISTED', 'PRICE_DROP', 'OTHER_COLOUR', 'DELISTED', 'HEARTBEAT', 'MONITOR_DOWN', 'MONITOR_RECOVERED', 'MONITOR_GAP', 'MONITOR_DEGRADED'];
const NOT_BUYABLE = new Set(['out_of_stock', 'coming_soon', 'back_soon']);
const IN_STOCK = ['in_stock', 'low_on_stock'];
const NO_STOCK = ['out_of_stock', 'coming_soon', 'back_soon'];
const SIZE_NAMES = ['XS', 'S', 'M', 'L', 'XL'];
const UNKNOWN_SIZES = 'beden bilgisi yok';
const BROWN_ID = '700';
const BROWN_NAMES = ['Kahverengi', 'Koyu kahverengi', 'Espresso']; // Zara may rename the colour; its code still marks it
const OTHER_COLOURS = Object.freeze([{ id: '800', name: 'Siyah' }, { id: '712', name: 'Ekru' }]);
const THE_COAT = Object.freeze({ seoId: PRODUCT.seoId, ref: PRODUCT.ref, name: 'SUNİ KÜRKLÜ KISA KABAN' });
// What the similar-coat searches can show; `wanted` is whether the search watch should care (worked out by hand).
const CATALOGUE = Object.freeze([
  { seoId: '01255732', ref: '1255/732', name: 'SUNİ KÜRK DETAYLI KISA KABAN', colour: { id: '704', name: 'Taba' }, wanted: true },
  { seoId: '02753210', ref: '2753/210', name: 'KISA SUNİ KÜRK CEKET', colour: { id: '701', name: 'Çikolata' }, wanted: true },
  { seoId: '02753210', ref: '2753/210', name: 'KISA SUNİ KÜRK CEKET', colour: { id: '800', name: 'Siyah' }, wanted: false },
  { seoId: '04086244', ref: '4086/244', name: 'YAKALI KISA SUNİ KÜRK KABAN', colour: { id: '700', name: 'Kahverengi' }, wanted: false },
  { seoId: '05854730', ref: '5854/730', name: 'SUNİ KÜRK UZUN KABAN', colour: { id: '700', name: 'Kahverengi' }, wanted: false },
]);
const PAGE_READABLE = new Set(['listed', 'noColours', 'gone410', 'gone404']);
const SEARCH_READABLE = new Set(['cards', 'empty']);
const PAGE2_TOKEN = 'SAYFA2';
const GONE_PAGE = fixture('page-gone.json');

// ---------------------------------------------------------------- seeded randomness (mulberry32)

function createRandom(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const weighted = (entries) => {
    let roll = next() * entries.reduce((sum, [weight]) => sum + weight, 0);
    for (const [weight, value] of entries) {
      roll -= weight;
      if (roll < 0) return value;
    }
    return entries.at(-1)[1];
  };
  const pick = (items) => items[Math.floor(next() * items.length)];
  return { next, weighted, pick, chance: (probability) => next() < probability, int: (min, max) => min + Math.floor(next() * (max - min + 1)) };
}

/** Each seed gets its own temperament: how fast the world changes, how cheap, how stocked, how broken. */
const createProfile = (random) => ({
  volatility: 0.1 + 0.9 * random.next(),
  cheap: random.next(),
  stocked: 0.15 + 0.7 * random.next(),
  zaraFlaky: 0.35 * random.next(),
  telegramFlaky: 0.45 * random.next(),
});

// ---------------------------------------------------------------- what Zara shows (plain data)

const toKurus = (lira) => Math.round(lira * 100);

function randomPrice(random, profile) {
  return random.chance(profile.cheap)
    ? random.pick([TARGET, TARGET - 0.01, TARGET - 1, 690, 590, random.int(399, 799)])
    : random.pick([TARGET + 0.01, TARGET + 1, 820, 1290, 2490, 3690, 6290]);
}

const randomStock = (random, profile) => random.pick(random.chance(profile.stocked) ? IN_STOCK : NO_STOCK);

/** One copy of one colour as one source shows it: headline price, photo, and sizes with their own stock and price. */
function randomCopy(random, profile, colour) {
  const lira = randomPrice(random, profile);
  const picked = SIZE_NAMES.filter(() => random.chance(0.6));
  const names = random.chance(0.04) ? [] : picked.length > 0 ? picked : ['M'];
  const sizes = names.map((name) => ({ name, availability: randomStock(random, profile), kurus: toKurus(random.chance(0.15) ? randomPrice(random, profile) : lira) }));
  return { colour, kurus: toKurus(lira), photo: random.weighted([[6, 'flat'], [2, 'model'], [1, 'none'], [1, 'foreign']]), sizes };
}

function randomColours(random, profile) {
  const brown = random.chance(0.75) ? [{ id: BROWN_ID, name: random.pick(BROWN_NAMES) }] : [];
  const colours = [...brown, ...OTHER_COLOURS.filter(() => random.chance(0.3))];
  const chosen = colours.length > 0 ? colours : [{ id: BROWN_ID, name: BROWN_NAMES[0] }];
  return chosen.map((colour) => randomCopy(random, profile, colour));
}

const restock = (random, profile, copy) => ({
  ...copy,
  sizes: copy.sizes.map((size) => (random.chance(0.5) ? { ...size, availability: randomStock(random, profile) } : size)),
});

function randomPage(random, profile) {
  if (random.chance(profile.zaraFlaky)) return { kind: random.pick(['http503', 'http403', 'block410', 'html200', 'malformed']), colours: [] };
  const kind = random.weighted([[6, 'listed'], [3, 'gone410'], [1, 'gone404'], [1, 'noColours']]);
  return { kind, colours: kind === 'listed' ? randomColours(random, profile) : [] };
}

/** The search card is fresher than the page Zara's CDN may hold: a colour can be left out, or its stock differ. */
function mirrorColours(random, profile, page) {
  if (page.kind !== 'listed') return PAGE_READABLE.has(page.kind) ? [] : randomColours(random, profile);
  return page.colours.filter(() => random.chance(0.85)).map((copy) => (random.chance(0.2) ? restock(random, profile, copy) : copy));
}

function randomRefSearch(random, profile, page) {
  if (random.chance(profile.zaraFlaky)) return { kind: random.pick(['http503', 'http429', 'html200', 'malformed']), colours: [], extras: [] };
  const extras = random.chance(0.3) ? randomCards(random, profile) : [];
  const source = random.weighted([[5, 'mirror'], [2, 'own'], [1, 'none']]);
  const colours = source === 'mirror' ? mirrorColours(random, profile, page) : source === 'own' ? randomColours(random, profile) : [];
  return { kind: colours.length + extras.length > 0 ? 'cards' : 'empty', colours, extras };
}

const randomCards = (random, profile) =>
  CATALOGUE.filter(() => random.chance(0.4)).map((product) => ({ product, copy: randomCopy(random, profile, product.colour) }));

function randomSimilar(random, profile) {
  if (random.chance(profile.zaraFlaky)) return { kind: random.pick(['http503', 'html200']), cards: [], page2: null };
  // The watched coat itself also turns up in the similar-coat search when it is on sale.
  const coat = random.chance(0.3) ? [{ product: { ...THE_COAT, wanted: true }, copy: randomCopy(random, profile, { id: BROWN_ID, name: BROWN_NAMES[0] }) }] : [];
  const cards = [...randomCards(random, profile), ...coat];
  if (cards.length === 0) return { kind: 'empty', cards, page2: null };
  const page2 = random.chance(0.15) ? (random.chance(0.4) ? { kind: 'http503', cards: [] } : { kind: 'cards', cards: randomCards(random, profile) }) : null;
  return { kind: 'cards', cards, page2 };
}

function nextWorld(random, profile, previous) {
  const changes = () => previous === null || random.chance(profile.volatility);
  const page = changes()
    ? randomPage(random, profile)
    : previous.page.kind === 'listed' && random.chance(0.35)
      ? { ...previous.page, colours: previous.page.colours.map((copy) => (random.chance(0.5) ? restock(random, profile, copy) : copy)) }
      : previous.page;
  const ref = changes() ? randomRefSearch(random, profile, page) : previous.ref;
  const similar = Object.fromEntries(SEARCH.queries.map((query) => [query, changes() ? randomSimilar(random, profile) : previous.similar[query]]));
  return { page, ref, similar };
}

function nextTelegram(random, profile, previous) {
  if (previous !== null && !random.chance(profile.volatility)) return previous;
  if (!random.chance(profile.telegramFlaky)) return { kind: 'ok', failing: [] };
  return random.chance(0.5) ? { kind: 'down', failing: EVENT_TYPES } : { kind: 'partial', failing: EVENT_TYPES.filter(() => random.chance(0.5)) };
}

// Mostly the 5-minute cadence; the sale-season 2 minutes; a quick re-run; a reminder-sized step; a stall; a repeat.
const randomStep = (random) => random.weighted([[70, 5], [8, 2], [7, 1], [5, 31], [5, 120], [5, 0]]);

// ---------------------------------------------------------------- Zara's answers as HTTP responses

const PHOTO_URLS = Object.freeze({
  flat: (id) => `https://static.zara.net/photos/${id}-e1.jpg?ts=1&w={width}`,
  model: (id) => `https://static.zara.net/photos/${id}-p.jpg?w={width}`,
  foreign: (id) => `https://example.com/photos/${id}-e1.jpg?w={width}`, // not Zara's CDN: must never be sent
});
const photoTemplate = (copy, seoId) => PHOTO_URLS[copy.photo]?.(`${seoId}${copy.colour.id}`) ?? null;

const pageColour = (copy, index) => ({
  id: copy.colour.id,
  productId: 553363800 + index,
  name: copy.colour.name,
  reference: `C${PRODUCT.seoId}${copy.colour.id}000-I2026`,
  price: copy.kurus,
  xmedia: copy.photo === 'none' ? [] : [{ type: 'image', name: `${PRODUCT.seoId}${copy.colour.id}-${copy.photo === 'model' ? 'p' : 'e1'}`, url: photoTemplate(copy, PRODUCT.seoId) }],
  sizes: copy.sizes.map((size, sizeIndex) => ({ availability: size.availability, id: sizeIndex + 1, name: size.name, price: size.kurus })),
});

const pageJson = (colours) => ({
  viewName: 'catalog/product-detail/product-detail',
  product: {
    id: 549061646,
    name: THE_COAT.name,
    state: 'visible',
    seo: { keyword: PRODUCT.slug, seoProductId: PRODUCT.seoId },
    detail: { reference: `${PRODUCT.seoId}-I2026`, displayReference: PRODUCT.ref, colors: colours.map(pageColour) },
  },
});

const cardJson = ({ product, copy }, index) => ({
  identifier: { id: String(index), displayReference: product.ref, reference: `C${product.seoId}${copy.colour.id}000-I2026` },
  name: product.name,
  type: 'Wear',
  seo: { seoProductId: product.seoId, discernProductId: 560000000 + index, keyword: 'suni-kurk-kaban' },
  color: copy.colour,
  pricing: { price: { current: { value: copy.kurus } } },
  media: copy.photo === 'none' ? [] : [{ asset: { type: 'image', url: photoTemplate(copy, product.seoId) } }],
  sizes: copy.sizes.map((size) => ({ nomenclature: { name: size.name }, availability: size.availability, pricing: { price: { current: { value: size.kurus } } } })),
});

const searchJson = (cards, hasNextPage) => ({
  components: Object.fromEntries(cards.map((card, index) => [String(10_000 + index), cardJson(card, 10_000 + index)])),
  ...(hasNextPage ? { context: { gridPaginationInfo: { hasNextPage: true, token: PAGE2_TOKEN } } } : {}),
});

const FAILED_ANSWERS = Object.freeze({
  http503: () => jsonResponse(503, 'unavailable'),
  http429: () => jsonResponse(429, 'Too Many Requests'),
  http403: () => jsonResponse(403, 'Access Denied'),
  block410: () => jsonResponse(410, '<html><body>Access Denied</body></html>'),
  html200: () => jsonResponse(200, '<!DOCTYPE html><html><body>Bir dakika...</body></html>'),
  malformed: () => jsonResponse(200, '{"product":{"detail":{"colors":[{"id":"700",'),
});

function pageResponse(page) {
  if (page.kind === 'listed') return jsonResponse(200, pageJson(page.colours));
  if (page.kind === 'noColours') return jsonResponse(200, pageJson([]));
  if (page.kind === 'gone410') return jsonResponse(410, GONE_PAGE);
  if (page.kind === 'gone404') return jsonResponse(404, GONE_PAGE);
  return FAILED_ANSWERS[page.kind]();
}

function searchResponse(answer, hasNextPage, cards) {
  return SEARCH_READABLE.has(answer.kind) ? jsonResponse(200, searchJson(cards, hasNextPage)) : FAILED_ANSWERS[answer.kind]();
}

/** A fake Zara serving the world of the current run; any request it does not expect is recorded. */
function createFakeZara() {
  const box = { world: null, unexpected: [] };
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url);
    const { world } = box;
    if (!pathname.includes('/grids/search')) return pageResponse(world.page);
    const query = searchParams.get('query');
    const secondPage = searchParams.get('token') === PAGE2_TOKEN;
    if (query === PRODUCT.ref && !secondPage) {
      return searchResponse(world.ref, false, [...world.ref.colours.map((copy) => ({ product: THE_COAT, copy })), ...world.ref.extras]);
    }
    const answer = world.similar[query];
    if (answer === undefined || (secondPage && answer.page2 === null)) {
      box.unexpected = [...box.unexpected, url];
      return jsonResponse(500, 'unexpected request');
    }
    return secondPage ? searchResponse(answer.page2, false, answer.page2.cards) : searchResponse(answer, answer.page2 !== null, answer.cards);
  };
  return { box, client: createZaraClient({ store: CONFIG.store, fetchImpl, retryDelayMs: 0 }) };
}

const delivers = (telegram, type) => !telegram.failing.includes(type);

/** Telegram as the check cycle sees it: delivers, fails everything, or fails some event types. */
function createFakeTelegram() {
  const box = { telegram: { kind: 'ok', failing: [] }, sent: [] };
  const send = async (event) => {
    const delivered = delivers(box.telegram, event.type);
    box.sent = [...box.sent, { event, delivered }];
    return { delivered, failed: delivered ? [] : ['telegram'] };
  };
  return { box, notifier: { hasRemoteChannel: true, send } };
}

/** Runs a promise to the end while the mocked clock lets collect.js's pauses between requests pass at once. */
async function settle(promise, timers) {
  let outcome = null;
  promise.then((value) => (outcome = { value }), (error) => (outcome = { error }));
  for (let turn = 0; outcome === null; turn += 1) {
    if (turn > 1_000) throw new Error('runCheck did not finish');
    await new Promise((resolve) => setImmediate(resolve));
    timers.tick(1_000);
  }
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

// ---------------------------------------------------------------- the oracle: what Zara showed in this run

/** Per size, whichever copy can sell it cheapest counts; a colour without size data counts by its price. */
function hitOf(copies, target) {
  const sized = copies.filter((copy) => copy.sizes.length > 0);
  if (sized.length === 0) {
    const price = Math.min(...copies.map((copy) => copy.kurus)) / 100;
    return price <= target ? { sizes: [UNKNOWN_SIZES], price } : null;
  }
  const buyable = sized.flatMap((copy) => copy.sizes).filter((size) => !NOT_BUYABLE.has(size.availability) && size.kurus / 100 <= target);
  if (buyable.length === 0) return null;
  return { sizes: [...new Set(buyable.map((size) => size.name))].sort(), price: Math.min(...buyable.map((size) => size.kurus)) / 100 };
}

function offersOf(entries, target) {
  const grouped = new Map();
  for (const { key, copy, wanted } of entries) grouped.set(key, { key, wanted, copies: [...(grouped.get(key)?.copies ?? []), copy] });
  return new Map(
    [...grouped].map(([key, offer]) => [
      key,
      { ...offer, hit: hitOf(offer.copies, target), hasPhoto: offer.copies.some((copy) => copy.photo === 'flat' || copy.photo === 'model') },
    ]),
  );
}

function productView(world) {
  const pageOk = PAGE_READABLE.has(world.page.kind);
  const refOk = SEARCH_READABLE.has(world.ref.kind);
  const copies = [...(refOk ? world.ref.colours : []), ...(pageOk ? world.page.colours : [])];
  const offers = offersOf(copies.map((copy) => ({ key: `${PRODUCT.seoId}:${copy.colour.id}`, copy, wanted: copy.colour.id === BROWN_ID })), PRODUCT.targetPrice);
  const failures = [pageOk, refOk].filter((ok) => !ok).length;
  return {
    checked: failures < 2, // one source down is a partial check; only both down leaves the watch blind
    complete: failures === 0,
    offers,
    brownVisible: [...offers.values()].some((offer) => offer.wanted),
  };
}

/**
 * A query whose first page fails is left out; a failing second page keeps the first one's cards. The watched
 * coat is judged by the product watch whenever that one could look, so the search then leaves it out.
 */
function similarView(world, productChecked) {
  const readable = SEARCH.queries.map((query) => world.similar[query]).filter((answer) => SEARCH_READABLE.has(answer.kind));
  const pages = readable.flatMap((answer) => [answer, ...(answer.page2 ? [answer.page2] : [])]).filter((page) => SEARCH_READABLE.has(page.kind));
  const cards = pages.flatMap((page) => page.cards);
  const judged = cards.filter(({ product }) => !(productChecked && product.seoId === PRODUCT.seoId));
  const offers = offersOf(judged.map(({ product, copy }) => ({ key: `${product.seoId}:${copy.colour.id}`, copy, wanted: product.wanted })), SEARCH.targetPrice);
  const complete = readable.length === SEARCH.queries.length && readable.every((answer) => answer.page2 === null || SEARCH_READABLE.has(answer.page2.kind));
  return { checked: readable.length > 0 && cards.length > 0, complete, offers };
}

// ---------------------------------------------------------------- invariants

const isReminder = (event) => event.title.startsWith('HATIRLATMA: ');
const statedSizes = (event) => (/Alınabilir beden: (.*)/.exec(event.message)?.[1].split(', ') ?? []).sort();
const isImportant = (event) => !ROUTINE_TYPES.has(event.type);
const typesOf = (events) => events.map((event) => event.type);

const statedPrice = (event) => Number(/HEDEF FİYAT! (\S+) TL/.exec(event.title)?.[1].replace(/\./g, '').replace(',', '.') ?? Number.NaN);

/** JSON keeps everything but keys whose value is undefined, which the code reads the same as missing keys. */
function withoutUndefined(value) {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, withoutUndefined(item)]));
}

/** A frozen saved state makes any in-place change of it by runCheck throw (ESM is strict). */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

const freshTracker = () => ({ alerted: false, lastDeliveredAt: null, reminders: 0, announced: [], hitSizes: [], missingSince: null });
const trackerOf = (memory, watchId, key) => memory.trackers.get(`${watchId}|${key}`) ?? freshTracker();
const watchViews = (view) => [[PRODUCT.id, view.product], [SEARCH.id, view.similar]];
const followed = (watchId, offer) => watchId === PRODUCT.id || offer.wanted; // a product watch follows every colour

// ownerListed: what the owner was last told about the brown coat being listed. lostChain: runs with lost important
// alerts, cleared by one getting through or by a fully checked run that lost nothing, kept through blind runs.
const createMemory = (ownerListed) => ({
  trackers: new Map(), ownerListed, brownSeenAt: null, lostChain: 0,
  outageStreak: 0, downDelivered: false, ownerThinksDown: false, recoveryLost: false, capped: 0,
});

function checkTargetHit(event, watchView, flag) {
  const offer = watchView.offers.get(event.offerKey);
  const name = `TARGET_HIT ${event.watchId} ${event.offerKey}`;
  if (!offer?.hit) return flag('3 no false alarm', `${name}: nothing buyable at or below the target was shown`);
  if (!followed(event.watchId, offer)) flag('3 no false alarm', `${name}: a coat this watch does not want`);
  if (event.priority !== (offer.wanted ? 5 : 4)) flag('3 no false alarm', `${name}: priority ${event.priority}, wanted colour ${offer.wanted}`);
  if (event.title.includes('BAŞKA RENK') === offer.wanted) flag('3 no false alarm', `${name}: colour note wrong in "${event.title}"`);
  if (Math.abs(statedPrice(event) - offer.hit.price) > 0.001) flag('3 no false alarm', `${name}: "${event.title}", buyable from ${offer.hit.price} TL`);
  if (statedSizes(event).join() !== offer.hit.sizes.join()) flag('3 no false alarm', `${name}: sizes ${statedSizes(event)}, buyable ${offer.hit.sizes}`);
  const [seoId, colourId] = event.offerKey.split(':');
  if (!String(event.url).startsWith('https://www.zara.com/tr/tr/') || !event.url.includes(`-p${seoId}.html`)) flag('3 no false alarm', `${name}: link ${event.url}`);
  const rightPhoto = /^https:\/\/static\.zara\.net\//.test(event.imageUrl ?? '') && event.imageUrl.includes(`${seoId}${colourId}-`) && event.imageUrl.endsWith('w=750');
  if (offer.hasPhoto ? !rightPhoto : event.imageUrl !== null) flag('3 photo of the right coat', `${name}: photo ${event.imageUrl}, Zara photo shown ${offer.hasPhoto}`);
  return undefined;
}

/** Invariants 3 and 6 for one attempted event (delivered or not: a wrong alarm is wrong either way). */
function checkEvent(event, { view, unchecked, outageStreak, memory, now }, flag) {
  const watchView = new Map(watchViews(view)).get(event.watchId);
  if (event.watchId !== undefined && !watchView?.checked) return flag('6 no claim without evidence', `${event.type} from ${event.watchId}, which Zara left unreadable`);
  const offer = watchView?.offers.get(event.offerKey);
  if (event.type === 'TARGET_HIT') return checkTargetHit(event, watchView, flag);
  if (event.type === 'LISTED' && event.priority === 5 && !view.product.brownVisible) flag('3 no false alarm', 'ÜRÜN SATIŞTA alarm while the wanted colour is not shown');
  if (event.type === 'LISTED' && view.product.offers.size === 0) flag('3 no false alarm', 'LISTED with nothing on offer');
  if (event.type === 'DELISTED' && view.product.brownVisible) flag('6 no claim without evidence', 'DELISTED while the wanted colour is shown');
  if (event.type === 'DELISTED' && !view.product.complete && memory.brownSeenAt !== null && now - memory.brownSeenAt < FORGET_AFTER_MS) {
    flag('6 no claim without evidence', `DELISTED with a source down, ${(now - memory.brownSeenAt) / MINUTE} min after the wanted colour was last seen`);
  }
  if (event.type === 'PRICE_DROP' && (!offer || offer.hit)) flag('3 no false alarm', `PRICE_DROP ${event.offerKey}: not shown, or a target hit`);
  if (event.type === 'OTHER_COLOUR' && (event.watchId !== PRODUCT.id || !offer || offer.wanted)) flag('3 no false alarm', `OTHER_COLOUR ${event.offerKey}`);
  if (event.type === 'MONITOR_DOWN' && (unchecked === 0 || outageStreak < CONFIG.failureThreshold)) flag('7 honest outage alerts', `MONITOR_DOWN after ${outageStreak} blind runs`);
  if (event.type === 'MONITOR_RECOVERED' && unchecked > 0) flag('7 honest outage alerts', 'MONITOR_RECOVERED while a watch is unreadable');
  return undefined;
}

function checkNoMissedAlarm({ view, telegram, delivered, memory }, flag) {
  if (!delivers(telegram, 'TARGET_HIT')) return;
  for (const [watchId, watchView] of watchViews(view)) {
    if (!watchView.checked) continue;
    for (const offer of watchView.offers.values()) {
      const tracker = trackerOf(memory, watchId, offer.key);
      if (!offer.hit || !followed(watchId, offer) || tracker.alerted) continue;
      if (delivered.some((event) => event.type === 'TARGET_HIT' && event.watchId === watchId && event.offerKey === offer.key)) continue;
      flag('2 no missed alarm', `${watchId} ${offer.key} buyable at ${offer.hit.price} TL (${offer.hit.sizes}), Telegram works, no alarm delivered in this episode`);
    }
  }
  if (!view.product.checked || !view.product.brownVisible || !delivers(telegram, 'LISTED') || memory.ownerListed === true) return;
  const listed = delivered.find((event) => event.type === 'LISTED');
  if (!listed) flag('2 no missed alarm', 'the wanted colour is shown, the owner does not know it is listed, Telegram works, no LISTED');
  else if (memory.ownerListed === false && listed.priority !== 5) flag('2 no missed alarm', `relisting announced at priority ${listed.priority}, not as the alarm`);
}

function checkReminder(event, tracker, sinceLast, flag) {
  if (!tracker.alerted) flag('4 no spam', `reminder for ${event.watchId} ${event.offerKey} without a delivered alarm in this episode`);
  if (sinceLast < CONFIG.remindMinutes) flag('4 no spam', `reminder for ${event.offerKey} ${sinceLast} min after the last alarm`);
  if (tracker.reminders >= CONFIG.maxReminders) flag('4 no spam', `reminder ${tracker.reminders + 1} for ${event.offerKey}, maxReminders ${CONFIG.maxReminders}`);
  if (event.priority !== 5) flag('4 no spam', `reminder for another colour ${event.offerKey}`);
}

function checkSpam({ delivered, memory, now }, flag, known) {
  const alarms = delivered.filter((event) => event.type === 'TARGET_HIT');
  for (const event of alarms) {
    const tracker = trackerOf(memory, event.watchId, event.offerKey);
    const sinceLast = tracker.lastDeliveredAt === null ? Infinity : (now - tracker.lastDeliveredAt) / MINUTE;
    if (isReminder(event)) {
      checkReminder(event, tracker, sinceLast, flag);
    } else if (tracker.alerted && statedSizes(event).every((size) => tracker.announced.includes(size))) {
      // A repeat inside an episode is meant for a size not announced in it yet ("another size comes into stock").
      const detail = `${event.watchId} ${event.offerKey} full alarm again after ${sinceLast} min for ${statedSizes(event)}, all announced already (${tracker.announced})`;
      flag('4 no spam', detail);
    }
  }
  for (const [key, events] of Map.groupBy(alarms, (event) => event.offerKey)) {
    if (new Set(events.map((event) => event.watchId)).size > 1) flag('4 no spam', `${key} alarmed by ${events.map((event) => event.watchId)} in one run`);
  }
}

function checkHealth({ result, telegram, sent, delivered, memory, unchecked, outageStreak }, flag, known) {
  const deliveredTypes = new Set(typesOf(delivered));
  const lostImportant = sent.some((send) => !send.delivered && isImportant(send.event));
  const deliveredImportant = delivered.some(isImportant);
  const lostChain = lostImportant ? memory.lostChain + 1 : deliveredImportant || unchecked === 0 ? 0 : memory.lostChain;
  if (result.uncheckedWatches !== unchecked) flag('5 honest ping', `uncheckedWatches ${result.uncheckedWatches}, Zara left ${unchecked} watch(es) unreadable`);
  const expected = lostChain >= 2 ? 'fail' : unchecked > 0 ? 'skip' : 'success';
  const { ping } = judgeRun(result, { saveFailed: false, failureThreshold: CONFIG.failureThreshold });
  if (ping !== expected) flag('5 honest ping', `ping ${ping}, expected ${expected} (lost now ${lostImportant}, lost-run count ${lostChain}, unchecked ${unchecked})`);
  if (outageStreak >= CONFIG.failureThreshold && delivers(telegram, 'MONITOR_DOWN') && !memory.downDelivered && !deliveredTypes.has('MONITOR_DOWN')) {
    flag('7 honest outage alerts', `${outageStreak} blind runs, Telegram works, no "ÇALIŞMIYOR" yet`);
  }
  if (unchecked === 0 && memory.ownerThinksDown && delivers(telegram, 'MONITOR_RECOVERED') && !deliveredTypes.has('MONITOR_RECOVERED')) {
    const detail = 'Zara is readable again, the owner was told "ÇALIŞMIYOR", Telegram works, no "yeniden çalışıyor"';
    flag('7 honest outage alerts', detail);
  }
  return { lostChain, deliveredTypes };
}

/**
 * An episode ends when the offer is shown without a buyable size at the target, or after an hour unseen in
 * complete runs. `hitSizes` follows the code's own record, which is put back when an event of the offer is lost.
 */
function nextTracker(tracker, offer, { complete, lost, now }) {
  if (offer && !offer.hit) return { ...tracker, alerted: false, reminders: 0, announced: [], missingSince: null, hitSizes: lost ? tracker.hitSizes : [] };
  if (offer) return { ...tracker, missingSince: null, hitSizes: lost ? tracker.hitSizes : offer.hit.sizes };
  const absent = { ...tracker, reminders: 0 }; // the spam check counts reminders only over unbroken sightings
  if (!complete) return absent;
  const missingSince = tracker.missingSince ?? now;
  return now - missingSince >= FORGET_AFTER_MS ? { ...absent, missingSince, alerted: false, announced: [], hitSizes: [] } : { ...absent, missingSince };
}

/** What the owner has been told, and what the code should remember, after this run (the oracle's own state). */
function rememberRun({ view, sent, delivered, memory, now, lostChain, deliveredTypes, outageStreak }) {
  const trackers = new Map(memory.trackers);
  let { capped } = memory;
  for (const event of delivered.filter((alarm) => alarm.type === 'TARGET_HIT')) {
    const tracker = trackers.get(`${event.watchId}|${event.offerKey}`) ?? freshTracker();
    const reminders = tracker.reminders + (isReminder(event) ? 1 : 0);
    capped += reminders === CONFIG.maxReminders && isReminder(event) ? 1 : 0;
    const announced = [...new Set([...tracker.announced, ...statedSizes(event)])];
    trackers.set(`${event.watchId}|${event.offerKey}`, { ...tracker, alerted: true, lastDeliveredAt: now, reminders, announced });
  }
  for (const [watchId, watchView] of watchViews(view)) {
    if (!watchView.checked) continue;
    const rolledBack = sent.filter((send) => !send.delivered && send.event.watchId === watchId && send.event.type !== 'PRICE_DROP');
    const lostKeys = new Set(rolledBack.map((send) => send.event.offerKey));
    const tracked = [...trackers.keys()].filter((id) => id.startsWith(`${watchId}|`)).map((id) => id.slice(watchId.length + 1));
    for (const key of new Set([...tracked, ...watchView.offers.keys()])) {
      const offer = watchView.offers.get(key);
      if (offer && !followed(watchId, offer)) continue;
      trackers.set(`${watchId}|${key}`, nextTracker(trackers.get(`${watchId}|${key}`) ?? freshTracker(), offer, { complete: watchView.complete, lost: lostKeys.has(key), now }));
    }
  }
  const lostDown = sent.some((send) => !send.delivered && send.event.type === 'MONITOR_DOWN');
  const healthNews = deliveredTypes.has('MONITOR_DOWN') || deliveredTypes.has('MONITOR_RECOVERED');
  return {
    trackers,
    capped,
    ownerListed: deliveredTypes.has('DELISTED') ? false : deliveredTypes.has('LISTED') ? view.product.brownVisible : memory.ownerListed,
    brownSeenAt: view.product.checked && view.product.brownVisible ? now : memory.brownSeenAt,
    lostChain,
    outageStreak,
    downDelivered: outageStreak > 0 && (memory.downDelivered || deliveredTypes.has('MONITOR_DOWN')),
    ownerThinksDown: deliveredTypes.has('MONITOR_RECOVERED') ? false : deliveredTypes.has('MONITOR_DOWN') || memory.ownerThinksDown,
    recoveryLost: healthNews ? false : memory.recoveryLost || (memory.ownerThinksDown && lostDown),
  };
}

function checkRun(context, flag, known) {
  const { result, view, sent, memory } = context;
  const roundTrip = JSON.parse(JSON.stringify(result.nextState));
  try {
    assert.deepStrictEqual(roundTrip, withoutUndefined(result.nextState));
  } catch {
    flag('1 state survives JSON', `the next state changes in a JSON round trip: ${JSON.stringify(result.nextState).slice(0, 300)}`);
  }
  const unchecked = [view.product.checked, view.similar.checked].filter((checked) => !checked).length;
  const outageStreak = unchecked > 0 ? memory.outageStreak + 1 : 0;
  const delivered = sent.filter((send) => send.delivered).map((send) => send.event);
  const lostTypes = sent.filter((send) => !send.delivered).map((send) => send.event.type).sort();
  if (typesOf(result.undelivered).sort().join() !== lostTypes.join()) flag('1 consistent result', `undelivered ${typesOf(result.undelivered)}, lost ${lostTypes}`);
  if (result.events.length !== sent.length) flag('1 consistent result', `${result.events.length} events, ${sent.length} sends`);
  const full = { ...context, delivered, unchecked, outageStreak };
  for (const { event } of sent) checkEvent(event, full, flag);
  checkNoMissedAlarm(full, flag);
  checkSpam(full, flag, known);
  const health = checkHealth(full, flag, known);
  return { nextState: roundTrip, memory: rememberRun({ ...full, ...health }) };
}

// ---------------------------------------------------------------- one timeline

function describeCopy(copy) {
  const sizes = copy.sizes.map((size) => `${size.name}${size.kurus === copy.kurus ? '' : `@${size.kurus / 100}`}${NOT_BUYABLE.has(size.availability) ? '-' : '+'}`);
  return `${copy.colour.id}@${copy.kurus / 100}[${sizes.join(' ')}]`;
}

function describeScene(world, telegram, step) {
  const page = world.page.kind === 'listed' ? `listed(${world.page.colours.map(describeCopy).join(' ')})` : world.page.kind;
  const ref = world.ref.kind === 'cards' ? `cards(${world.ref.colours.map(describeCopy).join(' ')}${world.ref.extras.length ? ` +${world.ref.extras.length} others` : ''})` : world.ref.kind;
  const similar = SEARCH.queries.map((query) => {
    const answer = world.similar[query];
    const cards = answer.cards.map(({ product, copy }) => `${product.seoId}:${describeCopy(copy)}`).join(' ');
    return SEARCH_READABLE.has(answer.kind) ? `${answer.kind}(${cards})${answer.page2 ? ` p2:${answer.page2.kind}` : ''}` : answer.kind;
  });
  const failing = telegram.kind === 'partial' ? `(fails ${telegram.failing.join(',')})` : '';
  return `+${step}min page=${page} ref=${ref} search=[${similar.join(' | ')}] telegram=${telegram.kind}${failing}`;
}

const describeSend = ({ event, delivered }) => `${delivered ? '' : 'LOST '}${event.type}${event.watchId ? ` ${event.watchId}` : ''}${event.offerKey ? ` ${event.offerKey}` : ''} p${event.priority} "${event.title}"${event.type === 'TARGET_HIT' ? ` [${statedSizes(event)}]` : ''}`;

const INSTALLED_STATE = Object.freeze({ watches: { [PRODUCT.id]: { listed: false, offers: {} } }, health: { lastHeartbeatAt: START, lastRunAt: START } });

/** Runs one seeded timeline and records every invariant violation (and every hit of a known bug) in `sink`. */
async function simulate({ seed, runs, timers, sink, slow = false, trace = null }) {
  const random = createRandom(seed);
  const profile = { ...createProfile(random), ...(slow ? { volatility: 0.03 + 0.12 * random.next() } : {}) };
  const zara = createFakeZara();
  const phone = createFakeTelegram();
  const fresh = random.chance(0.3); // a first install (or a lost state), else a watcher that knows the coat is gone
  let state = fresh ? { watches: {}, health: {} } : structuredClone(INSTALLED_STATE);
  let memory = createMemory(fresh ? undefined : false);
  let now = START;
  let world = null;
  let telegram = null;
  const scenes = [];
  for (let run = 0; run < runs; run += 1) {
    const step = randomStep(random);
    now += step * MINUTE;
    world = nextWorld(random, profile, world);
    telegram = nextTelegram(random, profile, telegram);
    zara.box.world = world;
    phone.box.telegram = telegram;
    phone.box.sent = [];
    scenes.push(describeScene(world, telegram, step));
    const timeline = scenes.slice(-3).map((scene, index, recent) => `  run ${run - recent.length + 1 + index}: ${scene}`).join('\n');
    const flag = (invariant, detail) => sink.violations.push({ seed, run, invariant, detail, timeline });
    const known = (bug, detail) => sink.known.set(bug, [...(sink.known.get(bug) ?? []), { seed, run, invariant: bug, detail, timeline }]);
    let result;
    try {
      const input = { config: CONFIG, state: deepFreeze(state), client: zara.client, notifier: phone.notifier, logger: silentLogger, now };
      result = await settle(runCheck(input), timers);
    } catch (error) {
      flag('1 runCheck never throws', error.stack);
      return;
    }
    const product = productView(world);
    const view = { product, similar: similarView(world, product.checked) };
    trace?.(`run ${run}: ${scenes.at(-1)}\n${phone.box.sent.map((send) => `    ${describeSend(send)}`).join('\n')}`);
    ({ nextState: state, memory } = checkRun({ result, view, telegram, sent: phone.box.sent, memory, now }, flag, known));
    sink.count(view, phone.box.sent, result);
  }
  sink.stats.cappedEpisodes += memory.capped;
  if (zara.box.unexpected.length > 0) sink.violations.push({ seed, run: runs, invariant: 'harness', detail: `unexpected requests ${zara.box.unexpected}`, timeline: '' });
}

// What each run adds to the statistics that prove the generator reaches the situations the invariants are about.
const COUNTERS = Object.freeze({
  coatAlarms: ({ alarms }) => alarms.filter((event) => event.watchId === PRODUCT.id && event.priority === 5).length,
  reminders: ({ alarms }) => alarms.filter(isReminder).length,
  otherColourAlarms: ({ alarms }) => alarms.filter((event) => event.priority === 4).length,
  similarAlarms: ({ alarms }) => alarms.filter((event) => event.watchId === SEARCH.id).length,
  photos: ({ alarms }) => alarms.filter((event) => event.imageUrl !== null).length,
  sizelessHits: ({ alarms }) => alarms.filter((event) => statedSizes(event).includes(UNKNOWN_SIZES)).length,
  relistings: ({ delivered }) => delivered.filter((event) => event.type === 'LISTED' && event.priority === 5).length,
  delistings: ({ delivered }) => typesOf(delivered).filter((type) => type === 'DELISTED').length,
  down: ({ delivered }) => typesOf(delivered).filter((type) => type === 'MONITOR_DOWN').length,
  recovered: ({ delivered }) => typesOf(delivered).filter((type) => type === 'MONITOR_RECOVERED').length,
  lostImportant: ({ sent }) => (sent.some((send) => !send.delivered && isImportant(send.event)) ? 1 : 0),
  blindRuns: ({ result }) => (result.uncheckedWatches > 0 ? 1 : 0),
  partialRuns: ({ view }) => (view.product.checked && !view.product.complete ? 1 : 0),
});

function createSink() {
  const stats = { runs: 0, cappedEpisodes: 0, ...Object.fromEntries(Object.keys(COUNTERS).map((name) => [name, 0])) };
  const count = (view, sent, result) => {
    const delivered = sent.filter((send) => send.delivered).map((send) => send.event);
    const run = { view, sent, result, delivered, alarms: delivered.filter((event) => event.type === 'TARGET_HIT') };
    stats.runs += 1;
    for (const [name, counter] of Object.entries(COUNTERS)) stats[name] += counter(run);
  };
  return { violations: [], known: new Map(), stats, count };
}

const formatViolation = (violation) => `seed ${violation.seed} run ${violation.run} [${violation.invariant}] ${violation.detail}\n${violation.timeline}`;

// Replays one timeline with every run and send printed: FUZZ_SEED=26 FUZZ_RUNS=40 node --test test/scenarios-fuzz.test.js
const REPLAY_SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : null;

async function fuzz(t, { seeds, runs, slow = false }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sink = createSink();
  const replay = REPLAY_SEED !== null && seeds.includes(REPLAY_SEED);
  const trace = replay ? (line) => t.diagnostic(line) : null;
  for (const seed of REPLAY_SEED === null ? seeds : replay ? [REPLAY_SEED] : []) {
    await simulate({ seed, runs: Number(process.env.FUZZ_RUNS ?? runs), timers: t.mock.timers, sink, slow, trace });
  }
  t.diagnostic(`${seeds.length} seeds x ${runs} runs: ${JSON.stringify(sink.stats)}`);
  for (const [bug, hits] of sink.known) t.diagnostic(`known bug "${bug}" (skipped): ${hits.length} hit(s), first at seed ${hits[0].seed} run ${hits[0].run}`);
  if (replay) [...sink.violations, ...[...sink.known.values()].flat()].forEach((violation) => t.diagnostic(formatViolation(violation)));
  assert.equal(sink.violations.length, 0, `${sink.violations.length} violation(s), first ones:\n${sink.violations.slice(0, 4).map(formatViolation).join('\n')}`);
  return sink.stats;
}

const range = (from, count) => Array.from({ length: count }, (_, index) => from + index);

test('config.json still describes the brown coat and the similar-coat search this fuzzer generates', () => {
  assert.ok(PRODUCT && SEARCH, 'one product watch and one search watch');
  assert.ok(PRODUCT.colorIds.includes(BROWN_ID), 'the wanted colour code is 700');
  assert.ok(SEARCH.queries.length > 0);
});

test('fuzz: 300 seeded timelines x 40 runs keep every alarm guarantee', async (t) => {
  const stats = await fuzz(t, { seeds: range(1, 300), runs: 40 });
  if (REPLAY_SEED !== null) return;
  // The generator must really reach the situations the invariants are about (the reminder cap needs the long timelines).
  for (const name of Object.keys(COUNTERS)) assert.ok(stats[name] > 0, `the fuzzer never produced ${name}`);
});

test('fuzz: 30 slow-changing timelines x 160 runs (long outages, long sales, reminder caps)', async (t) => {
  const stats = await fuzz(t, { seeds: range(10_001, 30), runs: 160, slow: true });
  if (REPLAY_SEED === null) assert.ok(stats.cappedEpisodes > 0, 'some sale lasted long enough to use up every reminder');
});

// ---------------------------------------------------------------- deterministic counterexamples

const brownAt = (lira, stock) => ({ colour: { id: BROWN_ID, name: 'Kahverengi' }, kurus: toKurus(lira), photo: 'flat', sizes: Object.entries(stock).map(([name, availability]) => ({ name, availability, kurus: toKurus(lira) })) });
const QUIET_SEARCH = { kind: 'cards', cards: [{ product: CATALOGUE[4], copy: { ...brownAt(3690, { M: 'in_stock' }), colour: CATALOGUE[4].colour } }], page2: null }; // a long coat: not wanted
const everyQuery = (answer) => Object.fromEntries(SEARCH.queries.map((query) => [query, answer]));
const scene = (copies, similar = QUIET_SEARCH) => ({ page: { kind: 'listed', colours: copies }, ref: { kind: 'cards', colours: copies, extras: [] }, similar: everyQuery(similar) });
const ZARA_DOWN = { page: { kind: 'http503', colours: [] }, ref: { kind: 'http503', colours: [], extras: [] }, similar: everyQuery({ kind: 'http503', cards: [], page2: null }) };
const FULL_PRICE = scene([brownAt(3690, { M: 'in_stock' })]);
const ON_SALE = scene([brownAt(790, { M: 'in_stock' })]);
const TELEGRAM_OK = { kind: 'ok', failing: [] };
const TELEGRAM_DOWN = { kind: 'down', failing: EVENT_TYPES };
const telegramFailing = (...types) => ({ kind: 'partial', failing: types });

const LISTED_STATE = Object.freeze({ watches: { [PRODUCT.id]: { listed: true, wantedSeenAt: START, offers: {} } }, health: { lastHeartbeatAt: START, lastRunAt: START } });

/** One scripted timeline: run(minute, world, telegram) -> what reached the phone, and the ping. */
function createScript(t, state = LISTED_STATE) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const zara = createFakeZara();
  const phone = createFakeTelegram();
  let saved = state;
  return async (minute, world, telegram = TELEGRAM_OK) => {
    zara.box.world = world;
    phone.box.telegram = telegram;
    phone.box.sent = [];
    const input = { config: CONFIG, state: saved, client: zara.client, notifier: phone.notifier, logger: silentLogger, now: START + minute * MINUTE };
    const result = await settle(runCheck(input), t.mock.timers);
    saved = JSON.parse(JSON.stringify(result.nextState));
    const delivered = phone.box.sent.filter((send) => send.delivered).map((send) => send.event);
    return { delivered, ping: judgeRun(result, { saveFailed: false, failureThreshold: CONFIG.failureThreshold }).ping };
  };
}

const alarmsIn = (delivered) => delivered.filter((event) => event.type === 'TARGET_HIT');

test('an alarm lost while Telegram is down arrives in the first run Telegram works, even after a Zara outage', async (t) => {
  const run = createScript(t);
  const lost = await run(0, ON_SALE, TELEGRAM_DOWN);
  await run(5, ZARA_DOWN, TELEGRAM_DOWN);
  await run(10, ZARA_DOWN); // Telegram is back, Zara is not: nothing to say yet
  const retried = await run(15, ON_SALE);

  assert.deepEqual(alarmsIn(lost.delivered), []);
  assert.deepEqual(typesOf(retried.delivered), ['TARGET_HIT']);
  assert.equal(retried.delivered[0].priority, 5);
  assert.doesNotMatch(retried.delivered[0].title, /HATIRLATMA/, 'the owner never saw the first one: it is not a reminder');
});

test('a long Zara outage and heartbeats lost run after run only ever skip the ping, never fail it', async (t) => {
  const run = createScript(t, { ...LISTED_STATE, health: {} });
  const pings = [];
  for (const minute of [0, 5, 10]) pings.push((await run(minute, FULL_PRICE, TELEGRAM_DOWN)).ping); // the first heartbeat is lost each time
  const outage = [];
  for (let minute = 15; minute <= 75; minute += 5) outage.push(await run(minute, ZARA_DOWN));

  assert.deepEqual(pings, ['success', 'success', 'success']);
  assert.ok(outage.every(({ ping }) => ping === 'skip'));
  assert.equal(outage.flatMap(({ delivered }) => typesOf(delivered)).filter((type) => type === 'MONITOR_DOWN').length, 1);
});

test('control: when the price-drop note arrives, the coat back in stock at the target rings a new alarm', async (t) => {
  const run = createScript(t);
  await run(0, ON_SALE);
  const soldOut = await run(5, scene([brownAt(700, { M: 'out_of_stock' })]));
  const back = await run(10, scene([brownAt(700, { M: 'in_stock' })]));

  assert.deepEqual(typesOf(soldOut.delivered), ['PRICE_DROP']);
  assert.deepEqual(typesOf(back.delivered), ['TARGET_HIT']);
});

test('a lost price-drop note does not swallow the alarm when the coat is buyable again (found by this fuzzer, fixed)', async (t) => {
  const run = createScript(t);
  await run(0, ON_SALE);
  await run(5, scene([brownAt(700, { M: 'out_of_stock' })]), TELEGRAM_DOWN); // sold out; the "price dropped" note is lost
  const back = await run(10, scene([brownAt(700, { M: 'in_stock' })]));

  assert.deepEqual(typesOf(back.delivered), ['TARGET_HIT'], 'back in stock at 700 TL after selling out: a new alarm, as in the control above');
});

test('a size that sells out and comes back within one sale is announced once, then only by the reminder', async (t) => {
  const run = createScript(t);
  const alarms = [];
  for (let minute = 0; minute < 30; minute += 5) {
    const stock = minute % 10 === 0 ? { M: 'in_stock', L: 'in_stock' } : { M: 'in_stock', L: 'out_of_stock' };
    alarms.push(...alarmsIn((await run(minute, scene([brownAt(790, stock)]))).delivered));
  }

  assert.equal(alarms.length, 1, `L was announced at minute 0, yet: ${alarms.map((event) => event.title)}`);
});

test('the watched coat on sale rings one alarm, not one per watch (found by this fuzzer, fixed)', async (t) => {
  const run = createScript(t);
  const coat = brownAt(790, { M: 'in_stock' });
  const { delivered } = await run(0, scene([coat], { kind: 'cards', cards: [{ product: { ...THE_COAT, wanted: true }, copy: coat }], page2: null }));

  assert.equal(alarmsIn(delivered).length, 1, `alarms from ${alarmsIn(delivered).map((event) => event.watchId)}`);
});

test('when the product watch is blind, the similar-coat search still rings for the watched coat', async (t) => {
  const run = createScript(t);
  const coat = brownAt(790, { M: 'in_stock' });
  const blind = { ...scene([coat], { kind: 'cards', cards: [{ product: { ...THE_COAT, wanted: true }, copy: coat }], page2: null }), page: { kind: 'http503', colours: [] }, ref: { kind: 'html200', colours: [], extras: [] } };
  const { delivered } = await run(0, blind);

  assert.deepEqual(alarmsIn(delivered).map((event) => event.watchId), [SEARCH.id]);
});

test('a lost ÇALIŞMIYOR does not cancel the one the owner already has: the recovery is still announced', async (t) => {
  const run = createScript(t);
  for (const minute of [0, 5, 10]) await run(minute, ZARA_DOWN); // "ÇALIŞMIYOR" reaches the phone
  await run(15, FULL_PRICE, telegramFailing('MONITOR_RECOVERED')); // back, but "yeniden çalışıyor" is lost
  for (const minute of [20, 25, 30]) await run(minute, ZARA_DOWN, TELEGRAM_DOWN); // down again; this alert is lost
  const back = await run(35, FULL_PRICE);

  assert.ok(typesOf(back.delivered).includes('MONITOR_RECOVERED'), 'the owner was last told "ÇALIŞMIYOR"');
});

test('a run that cannot see Zara does not reset the count of lost alarms, so a dead Telegram is still reported (found by this fuzzer, fixed)', async (t) => {
  const run = createScript(t);
  const pings = [];
  for (let minute = 0; minute < 60; minute += 5) pings.push((await run(minute, minute % 10 === 0 ? ON_SALE : ZARA_DOWN, TELEGRAM_DOWN)).ping);

  assert.ok(pings.includes('fail'), `the target alarm never reached the phone in an hour, yet the switch heard: ${pings}`);
});
