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

test('reads a product id that arrives as a number or without its leading zero', async () => {
  const { normalizeSeoId } = await import('../src/parse.js');
  const page = structuredClone(fixture('page-listed.json'));
  page.product.seo.seoProductId = 1255732;

  assert.equal(parseProductPage(page, STORE)[0].seoId, '01255732');
  assert.equal(parseProductPage(page, STORE)[0].key, '01255732:700');
  assert.equal(normalizeSeoId('06318023'), '06318023');
  assert.equal(normalizeSeoId(undefined), null);
});

test('compares references by their digits only', async () => {
  const { sameRef } = await import('../src/parse.js');

  assert.equal(sameRef('6318/023', '6318/023'), true);
  assert.equal(sameRef('6318/023/700', '6318/023'), true, 'a colour suffix does not hide the product');
  assert.equal(sameRef('6318 023', '6318/023'), true);
  assert.equal(sameRef('6318/027', '6318/023'), false);
  assert.equal(sameRef('6318/023', ''), false);
});

test('a zero or missing price is no price, so it can never look like a bargain', () => {
  const page = structuredClone(fixture('page-listed.json'));
  page.product.detail.colors[0].price = 0;
  for (const size of page.product.detail.colors[0].sizes) size.price = 0;
  assert.deepEqual(parseProductPage(page, STORE), []);

  const sized = structuredClone(fixture('page-listed.json'));
  for (const size of sized.product.detail.colors[0].sizes) size.price = 0;
  assert.ok(parseProductPage(sized, STORE)[0].sizes.every((size) => size.price === 6290), 'a zero size price falls back to the colour price');
});

test('"back soon" and "coming soon" sizes cannot be bought; unknown values count as buyable', async () => {
  const { isBuyable } = await import('../src/parse.js');

  assert.equal(isBuyable('back_soon'), false);
  assert.equal(isBuyable('coming_soon'), false);
  assert.equal(isBuyable('out_of_stock'), false);
  assert.equal(isBuyable('low_on_stock'), true);
  assert.equal(isBuyable('something_new'), true, 'a false alarm is cheaper than a missed one');
});

test('a reference with a leading zero is still the watched one, and availability casing does not matter', async () => {
  const { isBuyable, sameRef } = await import('../src/parse.js');

  assert.equal(sameRef('06318/023', '6318/023'), true);
  assert.equal(isBuyable('OUT_OF_STOCK'), false);
  assert.equal(isBuyable('In_Stock'), true);
});

test('prices are read from the fallback fields when the usual one is missing', () => {
  const page = structuredClone(fixture('page-listed.json'));
  delete page.product.detail.colors[0].price;
  assert.equal(parseProductPage(page, STORE)[0].price, 6290, 'the lowest size price stands in for the colour price');

  const grid = structuredClone(fixture('search-ref.json'));
  for (const component of Object.values(grid.components)) component.pricing.price = { value: 59000 };
  assert.equal(parseSearchGrid(grid, STORE)[0].price, 590);
});

test('product links keep keywords Zara already encoded and encode only what is unsafe', async () => {
  const { buildProductUrl } = await import('../src/parse.js');

  assert.equal(buildProductUrl(STORE, 'dik-yaka-kusakl%C4%B1-k%C4%B1sa-kaban', '06318333'), 'https://www.zara.com/tr/tr/dik-yaka-kusakl%C4%B1-k%C4%B1sa-kaban-p06318333.html');
  assert.equal(buildProductUrl(STORE, 'kısa kaban', '06318023', 7), 'https://www.zara.com/tr/tr/k%C4%B1sa%20kaban-p06318023.html?v1=7');
});

test('a product link survives characters outside the basic range', async () => {
  const { buildProductUrl } = await import('../src/parse.js');

  assert.equal(buildProductUrl(STORE, 'kaban-😀', '06318023'), 'https://www.zara.com/tr/tr/kaban-%F0%9F%98%80-p06318023.html');
});

test('picks the product photo: the flat shot on a product page, the grid photo on a search card, Zara\'s CDN only', () => {
  const page = structuredClone(fixture('page-listed.json'));
  const image = (name, url = `https://static.zara.net/assets/public/x/${name}/${name}.jpg?ts=1&w={width}`) => ({ type: 'image', kind: 'other', name, url });
  page.product.detail.colors[0].xmedia = [image('06318023700-p'), { type: 'video', name: '06318023700-e1', url: 'https://static.zara.net/v.mp4' }, image('06318023700-e1')];
  assert.equal(parseProductPage(page, STORE)[0].imageUrl, 'https://static.zara.net/assets/public/x/06318023700-e1/06318023700-e1.jpg?ts=1&w=750');

  page.product.detail.colors[0].xmedia = [image('06318023700-p')];
  assert.match(parseProductPage(page, STORE)[0].imageUrl, /06318023700-p\.jpg\?ts=1&w=750$/, 'no flat shot: the first photo');

  page.product.detail.colors[0].xmedia = [image('a', 'https://evil.example/a.jpg?w={width}')];
  assert.equal(parseProductPage(page, STORE)[0].imageUrl, null, 'a photo outside Zara\'s CDN is dropped');
  delete page.product.detail.colors[0].xmedia;
  assert.equal(parseProductPage(page, STORE)[0].imageUrl, null);

  const grid = structuredClone(fixture('search-ref.json'));
  const card = Object.values(grid.components)[0];
  card.media = [{ asset: { type: 'video', url: 'https://static.zara.net/v.mp4' } }, { asset: { type: 'image', url: 'https://static.zara.net/assets/public/y/c-p/c-p.jpg?ts=2&w={width}' } }];
  assert.equal(parseSearchGrid(grid, STORE)[0].imageUrl, 'https://static.zara.net/assets/public/y/c-p/c-p.jpg?ts=2&w=750');
});
