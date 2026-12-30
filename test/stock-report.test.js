import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sendStockReport, stockEvent } from '../src/stock-report.js';
import { PRODUCT_WATCH, STORE, fixture, makeOffer, silentLogger } from './helpers.js';

const XS_WATCH = { ...PRODUCT_WATCH, sizes: ['XS'] };
const withXs = (availability) => makeOffer({ sizes: [{ name: 'XS', availability, price: 3690 }, { name: 'M', availability: 'in_stock', price: 3690 }] });

function report(client, delivered = true) {
  const sent = [];
  const notifier = { send: async (event) => { sent.push(event); return { delivered }; } };
  return sendStockReport({ config: { store: STORE, watches: [XS_WATCH] }, client, notifier, logger: silentLogger }).then((ok) => ({ ok, sent }));
}
const emptySearch = async () => ({ components: {} });

test('reports only the wanted size, with price, link and low stock', () => {
  const event = stockEvent(XS_WATCH, withXs('low_on_stock'));

  assert.match(event.message, /3\.690 TL\nBeden: XS \(az kaldı\)\nKod: 6318\/023/);
  assert.equal(event.url, makeOffer().url);
  assert.equal(stockEvent(XS_WATCH, withXs('out_of_stock')), null);
});

test('says so when nothing is in stock', async () => {
  const { ok, sent } = await report({ fetchProductPage: async () => ({ listed: false, json: null }), searchGrid: emptySearch });

  assert.equal(ok, true);
  assert.deepEqual(sent.map((event) => event.title), ['Stok durumu']);
});

test('never claims "nothing in stock" when Zara could not be read', async () => {
  const down = async () => { throw new Error('HTTP 403'); };
  const { ok, sent } = await report({ fetchProductPage: down, searchGrid: down });

  assert.equal(ok, false);
  assert.deepEqual(sent, []);
});

test('fails when a message does not reach the phone', async () => {
  const { ok } = await report({ fetchProductPage: async () => ({ listed: true, json: fixture('page-listed.json') }), searchGrid: emptySearch }, false);

  assert.equal(ok, false);
});
