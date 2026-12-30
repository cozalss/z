// On-request report: which followed products can be bought right now in a wanted size, at any price.
// It reads and writes no saved state, so it never changes which alarms are still to come.

import { collectOffers } from './collect.js';
import { PRIORITY, isWantedSize, matchesWatch } from './evaluate.js';
import { isBuyable } from './parse.js';
import { formatTl } from './text.js';

const LOW_STOCK = 'low_on_stock';

const describeSize = (size) => `${size.name}${size.availability === LOW_STOCK ? ' (az kaldı)' : ''}`;

/** The message for one offer, or null when no wanted size of it can be bought. */
export function stockEvent(watch, offer) {
  const sizes = offer.sizes.filter((size) => isBuyable(size.availability) && isWantedSize(size, watch));
  if (sizes.length === 0) return null;
  const old = offer.oldPrice ? ` (eski fiyat ${formatTl(offer.oldPrice)})` : '';
  return {
    type: 'STOCK_REPORT',
    priority: PRIORITY.HIGH,
    tags: ['shopping_bags'],
    title: `Stokta: ${sizes.map((size) => size.name).join(', ')} · ${formatTl(offer.price)} - ${offer.name}`,
    message: `${offer.name} · ${offer.color} · ${formatTl(offer.price)}${old}\nBeden: ${sizes.map(describeSize).join(', ')}\nKod: ${watch.ref}`,
    url: offer.url,
    imageUrl: offer.imageUrl ?? null,
  };
}

function noStockEvent() {
  return {
    type: 'STOCK_REPORT',
    priority: PRIORITY.NORMAL,
    tags: ['shopping_bags'],
    title: 'Stok durumu',
    message: 'Listendeki ürünlerin hiçbirinde istediğin beden şu an stokta yok.',
    url: null,
  };
}

/** @returns {Promise<boolean>} whether every product was read and every message reached the phone */
export async function sendStockReport({ config, client, notifier, logger }) {
  const watches = config.watches.filter((watch) => watch.type === 'product');
  const results = await Promise.allSettled(watches.map((watch) => collectOffers(watch, client, config.store)));
  const unread = results.flatMap((result, index) => (result.status === 'rejected' ? [`${watches[index].label}: ${result.reason.message}`] : []));
  for (const message of unread) await logger.warn(`Stok okunamadı: ${message}`);

  const found = results.flatMap((result, index) => {
    if (result.status === 'rejected') return [];
    const watch = watches[index];
    return result.value.offers.filter((offer) => matchesWatch(offer, watch)).map((offer) => stockEvent(watch, offer)).filter((event) => event !== null);
  });
  // "Nothing in stock" is only said when every product was really read.
  const events = found.length > 0 ? found : unread.length === 0 ? [noStockEvent()] : [];
  let sent = 0;
  for (const event of events) {
    const { delivered } = await notifier.send(event, { remoteOnly: true });
    if (delivered) sent += 1;
    await logger.info(`${delivered ? 'Gönderildi' : 'GÖNDERİLEMEDİ'}: ${event.title}`);
  }
  return unread.length === 0 && sent === events.length;
}
