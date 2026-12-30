// Pure decision logic: previous state + fresh offers -> notification events + next state.

import { isBuyable, sameRef } from './parse.js';
import { formatTl, normalizeTr } from './text.js';

export const PRIORITY = Object.freeze({ MAX: 5, HIGH: 4, NORMAL: 3, LOW: 2 });

const MS_PER_MINUTE = 60_000;
const UNKNOWN_SIZE_LABEL = 'beden bilgisi yok';
// An offer must be absent this long (in complete, error-free cycles) before its alert state is forgotten.
const FORGET_HIT_AFTER_MS = 60 * MS_PER_MINUTE;
// How long the lowest price seen is remembered for price-drop notes (see priceMemory).
const PRICE_MEMORY_MS = 24 * 60 * MS_PER_MINUTE;

/** The wanted colour is recognised by name ("kahve" in "Koyu kahverengi") or by Zara's colour code ("700"). */
function matchesColor(offer, watch) {
  const terms = watch.colorIncludesAny ?? [];
  const ids = watch.colorIds ?? [];
  if (terms.length === 0 && ids.length === 0) return true;
  const color = normalizeTr(offer.color);
  return terms.some((term) => color.includes(normalizeTr(term))) || ids.includes(offer.colorId);
}

export function matchesWatch(offer, watch) {
  if (watch.ref && !sameRef(offer.ref, watch.ref)) return false;
  const name = normalizeTr(offer.name);
  if ((watch.nameIncludesAll ?? []).some((term) => !name.includes(normalizeTr(term)))) return false;
  if ((watch.nameExcludes ?? []).some((term) => name.includes(normalizeTr(term)))) return false;
  return matchesColor(offer, watch);
}

/** No size list in the watch means every size is wanted. */
export function isWantedSize(size, watch) {
  const wanted = (watch.sizes ?? []).map((name) => name.toUpperCase());
  return wanted.length === 0 || wanted.includes(size.name.toUpperCase());
}

/** Names of the wanted sizes that are buyable right now at or below the target price. */
export function sizesAtTarget(offer, watch) {
  if (offer.sizes.length === 0) {
    return offer.price <= watch.targetPrice ? [UNKNOWN_SIZE_LABEL] : [];
  }
  return offer.sizes
    .filter((size) => isBuyable(size.availability))
    .filter((size) => isWantedSize(size, watch))
    .filter((size) => size.price <= watch.targetPrice)
    .map((size) => size.name);
}

function describeOffer(offer) {
  const old = offer.oldPrice ? ` (eski fiyat ${formatTl(offer.oldPrice)})` : '';
  return `${offer.name} · ${offer.color} · ${formatTl(offer.price)}${old}`;
}

const OTHER_COLOUR_NOTE = 'Bu, izlediğin ürünün başka bir rengi. Kahverengiyse (Zara rengin adını değiştirmiş olabilir) hemen bak.';

/** The price the alert is about: the lowest price of the sizes that can be bought at the target. */
function priceOfHit(offer, hitSizes) {
  const prices = offer.sizes.filter((size) => hitSizes.includes(size.name) && isBuyable(size.availability)).map((size) => size.price);
  return prices.length > 0 ? Math.min(...prices) : offer.price;
}

/** What the price is judged against; an "any discount" watch has no real target to quote. */
function goalLine(watch) {
  return watch.anyDiscount ? 'Bu ürün için her indirim haber verilir.' : `Hedef: ${formatTl(watch.targetPrice)} ve altı.`;
}

/** An "any discount" note must say whether the coat can be bought: these coats are often sold out. */
function stockLines(watch, offer) {
  if (!watch.anyDiscount || offer.sizes.length === 0) return [];
  const buyable = offer.sizes.filter((size) => isBuyable(size.availability));
  const inStock = `Stokta olan beden: ${buyable.map((size) => size.name).join(', ')}`;
  if (buyable.some((size) => isWantedSize(size, watch))) return [inStock];
  if (buyable.length === 0) return ['Şu an hiçbir beden stokta yok. İndirimli stok gelirse ayrıca haber verilir.'];
  return [`İstediğin beden (${watch.sizes.join(', ')}) şu an stokta yok; gelirse ayrıca haber verilir. ${inStock}`];
}

function targetHitEvent(watch, offer, hitSizes, { isReminder, isWanted }) {
  const price = priceOfHit(offer, hitSizes);
  const lines = [
    describeOffer({ ...offer, price }),
    `Alınabilir beden: ${hitSizes.join(', ')}`,
    `${goalLine(watch)} Hemen satın al, sepet stok ayırmaz.`,
  ];
  return {
    type: 'TARGET_HIT',
    watchId: watch.id,
    offerKey: offer.key,
    priority: isWanted ? PRIORITY.MAX : PRIORITY.HIGH,
    tags: ['rotating_light', 'shopping_bags'],
    title: `${isReminder ? 'HATIRLATMA: ' : ''}${isWanted ? '' : 'BAŞKA RENK, '}${watch.anyDiscount ? 'İNDİRİMDE' : 'HEDEF FİYAT'}! ${formatTl(price)} - ${offer.name}`,
    message: (isWanted ? lines : [...lines, OTHER_COLOUR_NOTE]).join('\n'),
    url: offer.url,
    imageUrl: offer.imageUrl ?? null,
    opensPage: isWanted && !isReminder, // open the product page on the PC once, not on every reminder
  };
}

function priceDropEvent(watch, offer, previousPrice, isWanted) {
  return {
    type: 'PRICE_DROP',
    watchId: watch.id,
    offerKey: offer.key,
    priority: watch.type === 'product' && isWanted ? PRIORITY.HIGH : PRIORITY.NORMAL,
    tags: ['chart_with_downwards_trend'],
    title: `Fiyat düştü: ${formatTl(previousPrice)} -> ${formatTl(offer.price)} - ${offer.name}`,
    message: [describeOffer(offer), goalLine(watch), ...stockLines(watch, offer), ...(isWanted ? [] : [OTHER_COLOUR_NOTE])].join('\n'),
    url: offer.url,
    imageUrl: offer.imageUrl ?? null,
  };
}

/** The watched product appeared in a colour that is not the wanted one: worth one calm look, never an alarm. */
function otherColourEvent(watch, offer) {
  return {
    type: 'OTHER_COLOUR',
    watchId: watch.id,
    offerKey: offer.key, // lets a lost delivery roll the record back, so the note is sent again
    priority: PRIORITY.NORMAL,
    tags: ['art'],
    title: `Başka renkte satışta: ${watch.label}`,
    message: `${describeOffer(offer)}\n${OTHER_COLOUR_NOTE}`,
    url: offer.url,
    imageUrl: offer.imageUrl ?? null,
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
    imageUrl: offers[0].imageUrl ?? null,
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
    imageUrl: offers[0].imageUrl ?? null,
  };
}

function delistedEvent(watch, otherColoursRemain) {
  return {
    type: 'DELISTED',
    watchId: watch.id,
    priority: PRIORITY.LOW,
    tags: ['no_entry_sign'],
    title: `Ürün listeden kalktı: ${watch.label}`,
    message: otherColoursRemain
      ? 'İstediğin renk artık satışta değil; ürün başka renklerde hâlâ listede. Takip sürüyor.'
      : 'Ürün artık Zara sitesinde görünmüyor. Takip sürüyor.',
    url: null,
  };
}

/**
 * The price a drop is measured against: the lowest price of the last PRICE_MEMORY_MS, not only the
 * last run's. A price that bounces between two values (two Zara copies disagreeing) is then announced
 * once, when it first goes lower, instead of on every other run.
 */
function priceMemory(offer, previous, now) {
  if (previous === undefined) return { floor: undefined, lowestPrice: offer.price, lowestAt: now };
  const remembered = Number.isFinite(previous.lowestPrice) && now - (previous.lowestAt ?? 0) < PRICE_MEMORY_MS;
  const floor = remembered ? Math.min(previous.lowestPrice, previous.price) : previous.price;
  return offer.price <= floor
    ? { floor, lowestPrice: offer.price, lowestAt: now }
    : { floor, lowestPrice: floor, lowestAt: remembered ? previous.lowestAt : now };
}

function evaluateOffer({ watch, offer, previous, now, remindMinutes, maxReminders, isWanted }) {
  const hitSizes = sizesAtTarget(offer, watch);
  const { floor, lowestPrice, lowestAt } = priceMemory(offer, previous, now);
  const dropped = floor !== undefined && offer.price < floor;
  if (hitSizes.length === 0) {
    return {
      event: dropped ? priceDropEvent(watch, offer, floor, isWanted) : null,
      record: { price: offer.price, lowestPrice, lowestAt, hit: false, hitSizes: [], notifyCount: 0 },
    };
  }

  const wasHit = previous?.hit === true;
  // Sizes already announced in this sale episode (it ends when nothing is buyable at target). A size
  // that sells out and comes back while others stay buyable is not news: the next reminder lists it,
  // so a flapping size cannot fire the full alarm every few minutes.
  const announced = wasHit ? previous.announcedSizes ?? previous.hitSizes ?? [] : [];
  const hasNewSize = hitSizes.some((size) => !announced.includes(size));
  const notifyCount = wasHit ? previous.notifyCount ?? 0 : 0;
  const reminderDue =
    wasHit && notifyCount <= maxReminders && now - (previous.lastNotifiedAt ?? 0) >= remindMinutes * MS_PER_MINUTE;
  const shouldNotify = !wasHit || hasNewSize || reminderDue;
  // An "any discount" coat is a hit from its first markdown on: the next markdown is news of its own.
  const furtherDrop = watch.anyDiscount === true && dropped ? priceDropEvent(watch, offer, floor, isWanted) : null;

  return {
    event: shouldNotify ? targetHitEvent(watch, offer, hitSizes, { isReminder: wasHit && !hasNewSize, isWanted }) : furtherDrop,
    record: {
      price: offer.price,
      lowestPrice,
      lowestAt,
      hit: true,
      hitSizes,
      announcedSizes: shouldNotify ? [...new Set([...announced, ...hitSizes])] : announced,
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
export function evaluateWatch({ watch, offers, previous: savedState, now, remindMinutes, maxReminders, complete = true }) {
  const previous = savedState ?? {};
  const isProduct = watch.type === 'product';
  const wanted = offers.filter((offer) => matchesWatch(offer, watch));
  // A product watch also follows the product's other colours (offers are already limited to its id):
  // Zara may rename the wanted colour, and a sale on it must not slip through the colour filter.
  const followed = isProduct ? offers : wanted;
  // "Listed" means listed in a wanted colour: another colour alone never raises the relisting alarm.
  // In an incomplete cycle (one source failed) a missing wanted colour proves little: a listing is not
  // taken back on that evidence, or the next full cycle would ring a false relisting alarm. But only
  // for a while: a source that stays broken must not keep a vanished product "listed" for good, which
  // would swallow the alarm of its real return.
  // A state saved before wantedSeenAt existed knows only when it was last checked.
  // A listing with no time at all (a hand-made or very old state) counts as seen now: the time limit
  // then starts here instead of declaring it gone at the first incomplete run.
  const lastSeen = previous.wantedSeenAt ?? (previous.listed === true ? previous.checkedAt ?? now : undefined);
  const wantedSeenAt = wanted.length > 0 ? now : lastSeen;
  const recentlySeen = now - (lastSeen ?? 0) < FORGET_HIT_AFTER_MS;
  const listed = wanted.length > 0 || (!complete && previous.listed === true && recentlySeen);
  const events = [];

  // With no earlier state there is nothing to compare against. A listed product is still reported,
  // calmly: after a lost state it may be a relisting we would otherwise never mention.
  const isFirstRun = previous.listed === undefined;
  if (isProduct && isFirstRun && offers.length > 0) events.push(firstSightEvent(watch, offers));
  if (isProduct && !isFirstRun) {
    if (wanted.length > 0 && previous.listed !== true) events.push(listedEvent(watch, wanted));
    if (!listed && previous.listed === true) events.push(delistedEvent(watch, offers.length > 0));
  }

  const nextOffers = {};
  for (const offer of followed) {
    const isWanted = wanted.includes(offer);
    const savedRecord = previous.offers?.[offer.key];
    const previousRecord = savedRecord !== null && typeof savedRecord === 'object' ? savedRecord : undefined; // a damaged record starts afresh
    const { event, record } = evaluateOffer({
      watch,
      offer,
      previous: previousRecord,
      now,
      remindMinutes,
      // Another colour, or a coat followed for any discount, is worth one alert, not a series of reminders.
      maxReminders: isWanted && !watch.anyDiscount ? maxReminders : 0,
      isWanted,
    });
    if (event) events.push(event);
    else if (!isWanted && previousRecord === undefined && !isFirstRun) events.push(otherColourEvent(watch, offer));
    nextOffers[offer.key] = record;
  }

  return {
    events,
    next: { listed, wantedSeenAt, offers: { ...rememberUnseen(previous.offers, nextOffers, now, complete), ...nextOffers }, checkedAt: now },
  };
}

/**
 * Search results come and go between cycles. An offer that is missing right now keeps its last
 * price and alert state, so a drop is still noticed when it shows up again and a one-cycle
 * blip does not re-send an alert. Only after it has stayed away for FORGET_HIT_AFTER_MS of
 * complete cycles is its alert state cleared, so a genuine return alerts afresh.
 * In an incomplete cycle (some request failed) absence proves nothing and records are kept as is.
 */
function rememberUnseen(previousOffers, currentOffers, now, complete) {
  return Object.fromEntries(
    Object.entries(previousOffers ?? {})
      .filter(([key, record]) => !(key in currentOffers) && record !== null && typeof record === 'object')
      .map(([key, record]) => {
        if (!complete) return [key, record];
        const missingSince = record.missingSince ?? now;
        return now - missingSince >= FORGET_HIT_AFTER_MS
          ? [key, { price: record.price, hit: false, hitSizes: [], notifyCount: 0, missingSince }]
          : [key, { ...record, missingSince }];
      }),
  );
}
