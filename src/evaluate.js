// Pure decision logic: previous state + fresh offers -> notification events + next state.

import { isBuyable } from './parse.js';
import { formatTl, normalizeTr } from './text.js';

export const PRIORITY = Object.freeze({ MAX: 5, HIGH: 4, NORMAL: 3, LOW: 2 });

const MS_PER_MINUTE = 60_000;
const UNKNOWN_SIZE_LABEL = 'beden bilgisi yok';
// An offer must be absent this long (in complete, error-free cycles) before its alert state is forgotten.
const FORGET_HIT_AFTER_MS = 60 * MS_PER_MINUTE;

export function matchesWatch(offer, watch) {
  if (watch.ref && offer.ref !== watch.ref) return false;
  const name = normalizeTr(offer.name);
  const color = normalizeTr(offer.color);
  if ((watch.nameIncludesAll ?? []).some((term) => !name.includes(normalizeTr(term)))) return false;
  if ((watch.nameExcludes ?? []).some((term) => name.includes(normalizeTr(term)))) return false;
  const colorTerms = watch.colorIncludesAny ?? [];
  if (colorTerms.length > 0 && !colorTerms.some((term) => color.includes(normalizeTr(term)))) return false;
  return true;
}

/** Names of the wanted sizes that are buyable right now at or below the target price. */
export function sizesAtTarget(offer, watch) {
  if (offer.sizes.length === 0) {
    return offer.price <= watch.targetPrice ? [UNKNOWN_SIZE_LABEL] : [];
  }
  const wanted = (watch.sizes ?? []).map((size) => size.toUpperCase());
  return offer.sizes
    .filter((size) => isBuyable(size.availability))
    .filter((size) => wanted.length === 0 || wanted.includes(size.name.toUpperCase()))
    .filter((size) => size.price <= watch.targetPrice)
    .map((size) => size.name);
}

function describeOffer(offer) {
  const old = offer.oldPrice ? ` (eski fiyat ${formatTl(offer.oldPrice)})` : '';
  return `${offer.name} · ${offer.color} · ${formatTl(offer.price)}${old}`;
}

function targetHitEvent(watch, offer, hitSizes, isReminder) {
  return {
    type: 'TARGET_HIT',
    watchId: watch.id,
    offerKey: offer.key,
    priority: PRIORITY.MAX,
    tags: ['rotating_light', 'shopping_bags'],
    title: `${isReminder ? 'HATIRLATMA: ' : ''}HEDEF FİYAT! ${formatTl(offer.price)} - ${offer.name}`,
    message: `${describeOffer(offer)}\nAlınabilir beden: ${hitSizes.join(', ')}\nHedef: ${formatTl(watch.targetPrice)} ve altı. Hemen satın al, sepet stok ayırmaz.`,
    url: offer.url,
    opensPage: !isReminder, // open the product page on the PC once, not on every reminder
  };
}

function priceDropEvent(watch, offer, previousPrice) {
  return {
    type: 'PRICE_DROP',
    watchId: watch.id,
    offerKey: offer.key,
    priority: watch.type === 'product' ? PRIORITY.HIGH : PRIORITY.NORMAL,
    tags: ['chart_with_downwards_trend'],
    title: `Fiyat düştü: ${formatTl(previousPrice)} -> ${formatTl(offer.price)} - ${offer.name}`,
    message: `${describeOffer(offer)}\nHedef: ${formatTl(watch.targetPrice)} ve altı.`,
    url: offer.url,
  };
}

function listedEvent(watch, offers) {
  return {
    type: 'LISTED',
    watchId: watch.id,
    priority: PRIORITY.MAX,
    tags: ['tada'],
    title: `ÜRÜN SATIŞTA: ${watch.label}`,
    message: `Ürün Zara'da yeniden listelendi.\n${offers.map(describeOffer).join('\n')}`,
    url: offers[0].url,
    opensPage: true,
  };
}

/** First check of a product watch (or a lost state): say what we see, without the alarm of a relisting. */
function firstSightEvent(watch, offers) {
  return {
    type: 'LISTED',
    watchId: watch.id,
    priority: PRIORITY.NORMAL,
    tags: ['eyes'],
    title: `Ürün şu an satışta: ${watch.label}`,
    message: `İlk kontrolde ürün Zara'da satışta görüldü.\n${offers.map(describeOffer).join('\n')}`,
    url: offers[0].url,
  };
}

function delistedEvent(watch) {
  return {
    type: 'DELISTED',
    watchId: watch.id,
    priority: PRIORITY.LOW,
    tags: ['no_entry_sign'],
    title: `Ürün listeden kalktı: ${watch.label}`,
    message: 'Ürün artık Zara sitesinde görünmüyor. Takip sürüyor.',
    url: null,
  };
}

function evaluateOffer({ watch, offer, previous, now, remindMinutes, maxReminders }) {
  const hitSizes = sizesAtTarget(offer, watch);
  if (hitSizes.length === 0) {
    const dropped = previous !== undefined && offer.price < previous.price;
    return {
      event: dropped ? priceDropEvent(watch, offer, previous.price) : null,
      record: { price: offer.price, hit: false, hitSizes: [], notifyCount: 0 },
    };
  }

  const wasHit = previous?.hit === true;
  const hasNewSize = hitSizes.some((size) => !(previous?.hitSizes ?? []).includes(size));
  const notifyCount = wasHit ? previous.notifyCount ?? 0 : 0;
  const reminderDue =
    wasHit && notifyCount <= maxReminders && now - (previous.lastNotifiedAt ?? 0) >= remindMinutes * MS_PER_MINUTE;
  const shouldNotify = !wasHit || hasNewSize || reminderDue;

  return {
    event: shouldNotify ? targetHitEvent(watch, offer, hitSizes, wasHit && !hasNewSize) : null,
    record: {
      price: offer.price,
      hit: true,
      hitSizes,
      notifyCount: shouldNotify ? notifyCount + 1 : notifyCount,
      lastNotifiedAt: shouldNotify ? now : previous.lastNotifiedAt,
    },
  };
}

/**
 * @param {object} input
 * @param {object} input.watch        watch definition from config
 * @param {object[]} input.offers     every offer found for this watch (already limited to its ref/queries)
 * @param {object} [input.previous]   state saved by the previous run for this watch
 * @param {number} input.now          epoch milliseconds
 */
export function evaluateWatch({ watch, offers, previous = {}, now, remindMinutes, maxReminders, complete = true }) {
  const events = [];
  const listed = offers.length > 0;

  // With no earlier state there is nothing to compare against. A listed product is still reported,
  // calmly: after a lost state it may be a relisting we would otherwise never mention.
  const isFirstRun = previous.listed === undefined;
  if (watch.type === 'product' && isFirstRun && listed) events.push(firstSightEvent(watch, offers));
  if (watch.type === 'product' && !isFirstRun) {
    if (listed && previous.listed !== true) events.push(listedEvent(watch, offers));
    if (!listed && previous.listed === true) events.push(delistedEvent(watch));
  }

  const nextOffers = {};
  for (const offer of offers.filter((candidate) => matchesWatch(candidate, watch))) {
    const { event, record } = evaluateOffer({
      watch,
      offer,
      previous: previous.offers?.[offer.key],
      now,
      remindMinutes,
      maxReminders,
    });
    if (event) events.push(event);
    nextOffers[offer.key] = record;
  }

  return { events, next: { listed, offers: { ...rememberUnseen(previous.offers, nextOffers, now, complete), ...nextOffers }, checkedAt: now } };
}

/**
 * Search results come and go between cycles. An offer that is missing right now keeps its last
 * price and alert state, so a drop is still noticed when it shows up again and a one-cycle
 * blip does not re-send an alert. Only after it has stayed away for FORGET_HIT_AFTER_MS of
 * complete cycles is its alert state cleared, so a genuine return alerts afresh.
 * In an incomplete cycle (some request failed) absence proves nothing and records are kept as is.
 */
function rememberUnseen(previousOffers = {}, currentOffers, now, complete) {
  return Object.fromEntries(
    Object.entries(previousOffers)
      .filter(([key]) => !(key in currentOffers))
      .map(([key, record]) => {
        if (!complete) return [key, record];
        const missingSince = record.missingSince ?? now;
        return now - missingSince >= FORGET_HIT_AFTER_MS
          ? [key, { price: record.price, hit: false, hitSizes: [], notifyCount: 0, missingSince }]
          : [key, { ...record, missingSince }];
      }),
  );
}
