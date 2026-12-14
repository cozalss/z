import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export const STORE = Object.freeze({ id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' });

export function fixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

export function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

export const silentLogger = Object.freeze({ info: async () => {}, warn: async () => {}, error: async () => {} });

export function makeOffer(overrides = {}) {
  return {
    key: '06318023:700',
    seoId: '06318023',
    ref: '6318/023',
    name: 'SUNİ KÜRKLÜ KISA KABAN',
    color: 'Kahverengi',
    colorId: '700',
    price: 3690,
    oldPrice: null,
    season: 'I2025',
    url: 'https://www.zara.com/tr/tr/kisa-suni-kurk-kaban-p06318023.html?v1=1',
    sizes: [
      { name: 'M', availability: 'out_of_stock', price: 3690 },
      { name: 'XL', availability: 'in_stock', price: 3690 },
    ],
    ...overrides,
  };
}

export const PRODUCT_WATCH = Object.freeze({
  id: 'hedef',
  type: 'product',
  label: 'Suni Kürklü Kısa Kaban 6318/023',
  seoId: '06318023',
  ref: '6318/023',
  slug: 'kisa-suni-kurk-kaban',
  section: 'WOMAN',
  colorIncludesAny: ['kahve'],
  nameIncludesAll: [],
  nameExcludes: [],
  sizes: [],
  targetPrice: 590,
});
