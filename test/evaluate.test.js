import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PRIORITY, evaluateWatch, matchesWatch, sizesAtTarget } from '../src/evaluate.js';
import { PRODUCT_WATCH, makeOffer } from './helpers.js';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const OPTIONS = { remindMinutes: 30, maxReminders: 2 };

const atTarget = (overrides = {}) =>
  makeOffer({ price: 590, oldPrice: 3690, sizes: [{ name: 'M', availability: 'out_of_stock', price: 590 }, { name: 'XL', availability: 'in_stock', price: 590 }], ...overrides });

function run(offers, previous, now = NOW, watch = PRODUCT_WATCH) {
  return evaluateWatch({ watch, offers, previous, now, ...OPTIONS });
}

test('matches Turkish upper-case names against lower-case terms (dotless i)', () => {
  const watch = { nameIncludesAll: ['kürk', 'kısa'], nameExcludes: ['yakalı'], colorIncludesAny: ['kahve'] };

  assert.equal(matchesWatch(makeOffer({ name: 'KISA SUNİ KÜRK KABAN', color: 'Koyu kahverengi' }), watch), true);
  assert.equal(matchesWatch(makeOffer({ name: 'UZUN SUNİ KÜRK KABAN' }), watch), false);
  assert.equal(matchesWatch(makeOffer({ name: 'KISA SUNİ KÜRK YAKALI KABAN' }), watch), false);
  assert.equal(matchesWatch(makeOffer({ name: 'KISA SUNİ KÜRK KABAN', color: 'Siyah' }), watch), false);
});

test('counts only buyable, wanted sizes at or below the target price', () => {
  const offer = atTarget({ sizes: [
    { name: 'S', availability: 'low_on_stock', price: 590 },
    { name: 'M', availability: 'out_of_stock', price: 590 },
    { name: 'L', availability: 'coming_soon', price: 590 },
    { name: 'XL', availability: 'in_stock', price: 790 },
  ] });

  assert.deepEqual(sizesAtTarget(offer, PRODUCT_WATCH), ['S']);
  assert.deepEqual(sizesAtTarget(offer, { ...PRODUCT_WATCH, sizes: ['xl'] }), []);
  assert.deepEqual(sizesAtTarget(offer, { ...PRODUCT_WATCH, sizes: ['s', 'M'] }), ['S']);
});

test('stays silent while the product is not listed', () => {
  const { events, next } = run([], undefined);

  assert.deepEqual(events, []);
  assert.equal(next.listed, false);
});

test('raises a max-priority alert when the product gets listed again', () => {
  const { events, next } = run([makeOffer()], { listed: false, offers: {} });

  assert.deepEqual(events.map((event) => event.type), ['LISTED']);
  assert.equal(events[0].priority, PRIORITY.MAX);
  assert.equal(next.listed, true);
  assert.equal(next.offers['06318023:700'].hit, false);
});

test('raises the target alert with the buyable sizes and the product link', () => {
  const previous = { listed: true, offers: { '06318023:700': { price: 3690, hit: false, hitSizes: [], notifyCount: 0 } } };

  const { events, next } = run([atTarget()], previous);

  assert.deepEqual(events.map((event) => event.type), ['TARGET_HIT']);
  assert.equal(events[0].priority, PRIORITY.MAX);
  assert.match(events[0].title, /HEDEF FİYAT! 590 TL/);
  assert.match(events[0].message, /Alınabilir beden: XL/);
  assert.equal(events[0].url, makeOffer().url);
  assert.deepEqual(next.offers['06318023:700'], { price: 590, lowestPrice: 590, lowestAt: NOW, hit: true, hitSizes: ['XL'], announcedSizes: ['XL'], notifyCount: 1, lastNotifiedAt: NOW });
});

test('raises both alerts when the product reappears already at the target price', () => {
  const { events } = run([atTarget()], { listed: false, offers: {} });

  assert.deepEqual(events.map((event) => event.type), ['LISTED', 'TARGET_HIT']);
});

test('does not repeat the target alert before the reminder interval', () => {
  const first = run([atTarget()], { listed: true, offers: {} });

  const second = run([atTarget()], first.next, NOW + 5 * MINUTE);

  assert.deepEqual(second.events, []);
  assert.equal(second.next.offers['06318023:700'].lastNotifiedAt, NOW);
});

test('reminds after the interval, then stops after maxReminders', () => {
  let state = run([atTarget()], { listed: true, offers: {} }).next;
  const titles = [];
  for (let step = 1; step <= 5; step += 1) {
    const result = run([atTarget()], state, NOW + step * 31 * MINUTE);
    titles.push(...result.events.map((event) => event.title));
    state = result.next;
  }

  assert.equal(titles.length, OPTIONS.maxReminders);
  assert.ok(titles.every((title) => title.startsWith('HATIRLATMA: ')));
});

test('alerts again at once when another size comes into stock at the target price', () => {
  const first = run([atTarget()], { listed: true, offers: {} });
  const bothSizes = atTarget({ sizes: [{ name: 'M', availability: 'in_stock', price: 590 }, { name: 'XL', availability: 'in_stock', price: 590 }] });

  const second = run([bothSizes], first.next, NOW + MINUTE);

  assert.deepEqual(second.events.map((event) => event.type), ['TARGET_HIT']);
  assert.doesNotMatch(second.events[0].title, /HATIRLATMA/);
  assert.match(second.events[0].message, /Alınabilir beden: M, XL/);
});

test('alerts again when stock returns after selling out at the target price', () => {
  const soldOut = atTarget({ sizes: [{ name: 'XL', availability: 'out_of_stock', price: 590 }] });
  const hit = run([atTarget()], { listed: true, offers: {} });
  const gone = run([soldOut], hit.next, NOW + MINUTE);

  const back = run([atTarget()], gone.next, NOW + 2 * MINUTE);

  assert.deepEqual(gone.events, []);
  assert.deepEqual(back.events.map((event) => event.type), ['TARGET_HIT']);
});

test('reports a price drop that is still above the target', () => {
  const previous = { listed: true, offers: { '06318023:700': { price: 3690, hit: false, hitSizes: [], notifyCount: 0 } } };

  const { events } = run([makeOffer({ price: 1990, oldPrice: 3690, sizes: [{ name: 'XL', availability: 'in_stock', price: 1990 }] })], previous);

  assert.deepEqual(events.map((event) => event.type), ['PRICE_DROP']);
  assert.equal(events[0].priority, PRIORITY.HIGH);
  assert.match(events[0].title, /3\.690 TL -> 1\.990 TL/);
});

test('ignores a wanted size that is out of stock even at the target price', () => {
  const watch = { ...PRODUCT_WATCH, sizes: ['M'] };
  const previous = { listed: true, offers: { '06318023:700': { price: 590, hit: false, hitSizes: [], notifyCount: 0 } } };

  const { events } = run([atTarget()], previous, NOW, watch);

  assert.deepEqual(events, []);
});

test('reports a delisting once at low priority', () => {
  const { events, next } = run([], { listed: true, offers: {} });

  assert.deepEqual(events.map((event) => event.type), ['DELISTED']);
  assert.equal(events[0].priority, PRIORITY.LOW);
  assert.deepEqual(run([], next).events, []);
});

test('a search watch does not announce listings and uses normal priority for drops', () => {
  const watch = { ...PRODUCT_WATCH, id: 'benzer', type: 'search', ref: undefined };
  const firstSight = run([makeOffer()], undefined, NOW, watch);
  const drop = run([makeOffer({ price: 2490, sizes: [{ name: 'XL', availability: 'in_stock', price: 2490 }] })], firstSight.next, NOW + MINUTE, watch);

  assert.deepEqual(firstSight.events, []);
  assert.equal(drop.events[0].type, 'PRICE_DROP');
  assert.equal(drop.events[0].priority, PRIORITY.NORMAL);
});

test('does not mutate the previous state', () => {
  const previous = Object.freeze({ listed: true, offers: Object.freeze({ '06318023:700': Object.freeze({ price: 3690, hit: false, hitSizes: [], notifyCount: 0 }) }) });

  assert.doesNotThrow(() => run([atTarget()], previous));
});

test('notices a price drop on an offer that vanished from the results for a while', () => {
  const watch = { ...PRODUCT_WATCH, id: 'benzer', type: 'search', ref: undefined };
  const seen = run([makeOffer()], undefined, NOW, watch);
  const missing = run([], seen.next, NOW + MINUTE, watch);

  const back = run([makeOffer({ price: 1990, sizes: [{ name: 'XL', availability: 'in_stock', price: 1990 }] })], missing.next, NOW + 2 * MINUTE, watch);

  assert.deepEqual(missing.events, []);
  assert.equal(missing.next.offers['06318023:700'].price, 3690);
  assert.deepEqual(back.events.map((event) => event.type), ['PRICE_DROP']);
});

test('does not re-send the target alert after a short absence from the results', () => {
  const watch = { ...PRODUCT_WATCH, id: 'benzer', type: 'search', ref: undefined };
  const hit = run([atTarget()], undefined, NOW, watch);
  const missing = run([], hit.next, NOW + MINUTE, watch);

  const back = run([atTarget()], missing.next, NOW + 2 * MINUTE, watch);

  assert.equal(hit.events.length, 1);
  assert.deepEqual(missing.events, []);
  assert.deepEqual(back.events, [], 'still the same hit: only the reminder timer applies');
  assert.equal(back.next.offers['06318023:700'].missingSince, undefined);
});

test('alerts afresh when an offer returns at the target price after a long absence', () => {
  const watch = { ...PRODUCT_WATCH, id: 'benzer', type: 'search', ref: undefined };
  let state = run([atTarget()], undefined, NOW, watch).next;
  for (let minute = 1; minute <= 61; minute += 1) state = run([], state, NOW + minute * MINUTE, watch).next;

  const back = run([atTarget()], state, NOW + 62 * MINUTE, watch);

  assert.deepEqual(back.events.map((event) => event.type), ['TARGET_HIT']);
  assert.doesNotMatch(back.events[0].title, /HATIRLATMA/);
});

test('an incomplete cycle proves nothing about missing offers', () => {
  const watch = { ...PRODUCT_WATCH, id: 'benzer', type: 'search', ref: undefined };
  let state = run([atTarget()], undefined, NOW, watch).next;
  for (let minute = 1; minute <= 30; minute += 1) {
    state = evaluateWatch({ watch, offers: [], previous: state, now: NOW + minute * MINUTE, ...OPTIONS, complete: false }).next;
  }

  assert.equal(state.offers['06318023:700'].hit, true);
  assert.equal(state.offers['06318023:700'].missingSince, undefined);
});

test('treats an availability value it has never seen as buyable', () => {
  const offer = atTarget({ sizes: [{ name: 'XL', availability: 'back_in_stock_soon_v2', price: 590 }] });

  assert.deepEqual(sizesAtTarget(offer, PRODUCT_WATCH), ['XL']);
});

test('reports a listed product calmly on the very first run of a product watch', () => {
  const { events, next } = run([makeOffer()], undefined);

  assert.deepEqual(events.map((event) => [event.type, event.priority]), [['LISTED', PRIORITY.NORMAL]]);
  assert.equal(next.listed, true);
  assert.deepEqual(run([], undefined).events, [], 'nothing to say when it is not listed');
});

test('tags offer alerts with the offer they belong to', () => {
  const { events } = run([atTarget()], { listed: true, offers: {} });

  assert.equal(events[0].offerKey, '06318023:700');
});

const DISCOUNT_WATCH = { ...PRODUCT_WATCH, targetPrice: 3689, anyDiscount: true };
const pricedAt = (price, availability) => makeOffer({ price, sizes: [{ name: 'M', availability, price }] });

test('an any-discount watch is silent at full price, then reports a sold-out markdown and its restock', () => {
  const first = run([pricedAt(3690, 'in_stock')], { listed: true, offers: {} }, NOW, DISCOUNT_WATCH);
  const markdown = run([pricedAt(2590, 'out_of_stock')], first.next, NOW + MINUTE, DISCOUNT_WATCH);
  const restock = run([pricedAt(2590, 'in_stock')], markdown.next, NOW + 2 * MINUTE, DISCOUNT_WATCH);

  assert.deepEqual(first.events, []);
  assert.deepEqual(markdown.events.map((event) => event.type), ['PRICE_DROP']);
  assert.match(markdown.events[0].message, /hiçbir beden stokta yok/);
  assert.deepEqual(restock.events.map((event) => event.type), ['TARGET_HIT']);
  assert.match(restock.events[0].title, /^İNDİRİMDE!/);
});

test('an any-discount watch reports every further markdown once and sends no reminders', () => {
  const first = run([pricedAt(2590, 'in_stock')], { listed: true, offers: {} }, NOW, DISCOUNT_WATCH);
  const later = run([pricedAt(2590, 'in_stock')], first.next, NOW + 45 * MINUTE, DISCOUNT_WATCH);
  const second = run([pricedAt(1790, 'in_stock')], later.next, NOW + 46 * MINUTE, DISCOUNT_WATCH);
  const same = run([pricedAt(1790, 'in_stock')], second.next, NOW + 47 * MINUTE, DISCOUNT_WATCH);

  assert.deepEqual(first.events.map((event) => event.type), ['TARGET_HIT']);
  assert.deepEqual(later.events, []);
  assert.deepEqual(second.events.map((event) => event.type), ['PRICE_DROP']);
  assert.match(second.events[0].message, /Stokta olan beden: M/);
  assert.deepEqual(same.events, []);
});

test('an any-discount watch with a wanted size says when only other sizes are left, and rings when it returns', () => {
  const watch = { ...DISCOUNT_WATCH, sizes: ['XS', 'XS-S'] };
  const stock = (price, xs) => makeOffer({ price, sizes: [{ name: 'XS', availability: xs, price }, { name: 'M', availability: 'in_stock', price }] });
  const first = run([stock(3690, 'in_stock')], { listed: true, offers: {} }, NOW, watch);
  const markdown = run([stock(2590, 'out_of_stock')], first.next, NOW + MINUTE, watch);
  const restock = run([stock(2590, 'in_stock')], markdown.next, NOW + 2 * MINUTE, watch);

  assert.deepEqual(markdown.events.map((event) => event.type), ['PRICE_DROP']);
  assert.match(markdown.events[0].message, /\(XS, XS-S\) şu an stokta yok.*Stokta olan beden: M/);
  assert.deepEqual(restock.events.map((event) => event.type), ['TARGET_HIT']);
  assert.match(restock.events[0].message, /Alınabilir beden: XS\n/);
});
