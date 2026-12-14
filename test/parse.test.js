import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseProductPage, parseSearchGrid, seasonOf } from '../src/parse.js';
import { STORE, fixture } from './helpers.js';

test('parses a listed product page into one offer per colour with prices in TL', () => {
  const offers = parseProductPage(fixture('page-listed.json'), STORE);

  assert.equal(offers.length, 1);
  const [offer] = offers;
  assert.equal(offer.ref, '1255/732');
  assert.equal(offer.key, '01255732:700');
  assert.equal(offer.color, 'Kahverengi');
  assert.equal(offer.price, 6290);
  assert.equal(offer.oldPrice, null);
  assert.equal(offer.season, 'I2026');
  assert.equal(offer.url, 'https://www.zara.com/tr/tr/suni-kurk-kombine-kisa-kaban-p01255732.html?v1=553363828');
  assert.deepEqual(
    offer.sizes.map((size) => `${size.name}:${size.availability}`),
    ['XS:out_of_stock', 'S:out_of_stock', 'M:low_on_stock', 'L:in_stock', 'XL:in_stock', 'XXL:out_of_stock'],
  );
});

test('reads the old price of a discounted product page', () => {
  const offers = parseProductPage(fixture('page-discounted.json'), STORE);

  assert.equal(offers.length, 2);
  assert.ok(offers.every((offer) => offer.price === 1690 && offer.oldPrice === 2890));
  assert.ok(offers[0].sizes.every((size) => size.price === 1690));
});

test('returns no offers for the page Zara serves when a product is gone', () => {
  assert.deepEqual(parseProductPage(fixture('page-gone.json'), STORE), []);
  assert.deepEqual(parseProductPage(null, STORE), []);
});

test('parses search results found by reference', () => {
  const offers = parseSearchGrid(fixture('search-ref.json'), STORE);

  assert.equal(offers.length, 1);
  assert.equal(offers[0].ref, '1255/732');
  assert.equal(offers[0].price, 6290);
  assert.equal(offers[0].sizes.length, 6);
  assert.match(offers[0].url, /^https:\/\/www\.zara\.com\/tr\/tr\/.+-p01255732\.html\?v1=\d+$/);
});

test('reads the previous price of discounted search results', () => {
  const offers = parseSearchGrid(fixture('search-mixed.json'), STORE);
  const discounted = offers.filter((offer) => offer.oldPrice !== null);

  assert.ok(offers.length > discounted.length, 'fixture should also contain full-price items');
  assert.ok(discounted.length >= 1);
  assert.ok(discounted.every((offer) => offer.ref === '4344/657' && offer.price === 1690 && offer.oldPrice === 2890));
});

test('returns no offers for an empty or malformed search response', () => {
  assert.deepEqual(parseSearchGrid({ components: {} }, STORE), []);
  assert.deepEqual(parseSearchGrid(undefined, STORE), []);
  assert.deepEqual(parseSearchGrid({ components: { 1: { name: 'banner' } } }, STORE), []);
});

test('extracts the season code from a Zara reference', () => {
  assert.equal(seasonOf('C06318023700000-I2025'), 'I2025');
  assert.equal(seasonOf('C01255716716015-V2027'), 'V2027');
  assert.equal(seasonOf(undefined), null);
});

test('reads prices that arrive as numeric strings', () => {
  const page = structuredClone(fixture('page-listed.json'));
  for (const color of page.product.detail.colors) color.price = String(color.price);

  assert.equal(parseProductPage(page, STORE)[0].price, 6290);
});
