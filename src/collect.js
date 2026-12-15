// Gathers the current offers for one watch from Zara, using two independent signals for
// product watches (the product page and a search by reference) so one broken endpoint
// cannot hide a relisting.

import { isBuyable, normalizeSeoId, parseProductPage, parseSearchGrid, sameRef } from './parse.js';

const REQUEST_GAP_MS = 400;
const MAX_SEARCH_PAGES = 3; // 20 results per page; relevant matches rank at the top

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Per size, the cheapest copy that can be bought, else the cheapest of the two. The chosen copy is
 * taken whole, so price and availability always come from the same source: "in stock at 900 TL" and
 * "sold out at 700 TL" must never merge into "in stock at 700 TL".
 */
function preferBuyableSize(sizes) {
  const buyable = sizes.filter((size) => isBuyable(size.availability));
  return (buyable.length > 0 ? buyable : sizes).reduce((best, size) => (size.price < best.price ? size : best));
}

/** Keys sizes by name; a nameless or repeated name gets its position, so no size of a copy is lost. */
function sizeKeys(sizes) {
  const seen = new Map();
  return sizes.map((size, index) => {
    if (!size.name) return `#${index}`;
    const count = (seen.get(size.name) ?? 0) + 1;
    seen.set(size.name, count);
    return count === 1 ? size.name : `${size.name}#${count}`;
  });
}

function combineSizes(first, second) {
  const firstKeys = sizeKeys(first);
  const sizes = new Map(first.map((size, index) => [firstKeys[index], size]));
  const secondKeys = sizeKeys(second);
  for (const [index, size] of second.entries()) {
    const known = sizes.get(secondKeys[index]);
    sizes.set(secondKeys[index], known === undefined ? size : preferBuyableSize([known, size]));
  }
  return [...sizes.values()];
}

/**
 * Two copies of one offer (the fresh search card and the product page, which Zara's CDN may hold for
 * minutes) can disagree while a sale starts or stock moves. What either copy says could mean "buy now"
 * is kept, each size as one copy states it: a false alarm is cheaper than a missed one, but a hit
 * nobody stated is not. The offer's headline price is the lower one: it is stable while the copies
 * disagree, so it cannot flap and repeat a price-drop note (hits are decided per size above).
 */
function combineCopies(first, second) {
  const cheaper = second.price < first.price ? second : first;
  return {
    ...first,
    price: cheaper.price,
    oldPrice: cheaper.oldPrice ?? first.oldPrice ?? second.oldPrice,
    imageUrl: first.imageUrl ?? second.imageUrl ?? null,
    sizes: combineSizes(first.sizes, second.sizes),
  };
}

function mergeByKey(offerLists) {
  const merged = new Map();
  for (const offer of offerLists.flat()) {
    const known = merged.get(offer.key);
    merged.set(offer.key, known === undefined ? offer : combineCopies(known, offer));
  }
  return [...merged.values()];
}

/** Zara answered with products, yet none could be read: the format changed and we would be blind. */
function assertParsed(parsedCount, rawCount, source) {
  if (rawCount > 0 && parsedCount === 0) {
    throw new Error(`${source} ürün içeriyor ama hiçbiri okunamadı (Zara yanıt biçimi değişmiş olabilir)`);
  }
}

function offersFromPage(page, watch, store) {
  if (!page.listed) return { offers: [], warnings: [] };
  const product = page.json.product;
  // The watched address shows some other product: a redirect to a successor, or a changed id format.
  // Reading that as "not listed" would hide the change, so it is reported instead.
  if (normalizeSeoId(product?.seo?.seoProductId) !== normalizeSeoId(watch.seoId)) {
    throw new Error(`Ürün sayfası başka bir ürünü gösteriyor (${product?.detail?.displayReference ?? '?'} ${product?.name ?? ''}); adres ya da Zara biçimi değişmiş olabilir`);
  }
  // The address was just verified to be the watched product, so an offer missing its reference is ours.
  const parsed = parseProductPage(page.json, store).map((offer) => (offer.ref ? offer : { ...offer, ref: watch.ref }));
  // An explicitly empty colour list is a product with nothing on offer; a missing one is a format change.
  const colours = product?.detail?.colors;
  assertParsed(parsed.length, Array.isArray(colours) ? colours.length : 1, 'Ürün sayfası');
  // A colour Zara prices that could not be read may be the wanted one: say so instead of dropping it.
  const priced = (Array.isArray(colours) ? colours : []).filter((colour) => colour !== null && typeof colour === 'object' && colour.priceUnavailable !== true);
  const unread = priced.length - parsed.length;
  const warnings = unread > 0 ? [`Ürün sayfasında ${unread} renk okunamadı (Zara yanıt biçimi değişmiş olabilir)`] : [];
  return { offers: parsed, warnings };
}

function offersFromRefSearch(grid, watch, store) {
  const parsed = parseSearchGrid(grid, store);
  assertParsed(parsed.length, Object.keys(grid.components).length, 'Referans araması');
  const matched = parsed.filter((offer) => sameRef(offer.ref, watch.ref));
  // The search shows a card of the watched product (one per colour) that could not be read, e.g. a
  // new price field: readable cards, even of the same product in another colour, must not hide that.
  const shown = Object.values(grid.components).filter((component) => sameRef(component?.identifier?.displayReference, watch.ref)).length;
  if (shown > matched.length) throw new Error('Referans araması ürünü gösteriyor ama kartı okunamadı (Zara yanıt biçimi değişmiş olabilir)');
  return matched;
}

async function collectProductOffers(watch, client, store) {
  const [page, search] = await Promise.allSettled([
    client.fetchProductPage({ slug: watch.slug, seoId: watch.seoId }).then((result) => offersFromPage(result, watch, store)),
    client.searchGrid({ query: watch.ref, section: watch.section }).then((grid) => offersFromRefSearch(grid, watch, store)),
  ]);
  const signals = [page, search];
  const failures = signals.filter((result) => result.status === 'rejected').map((result) => result.reason.message);
  if (failures.length === signals.length) throw new Error(failures.join(' | '));

  const pageOffers = page.status === 'fulfilled' ? page.value.offers : [];
  const searchOffers = search.status === 'fulfilled' ? search.value : [];
  const offers = mergeByKey([searchOffers, pageOffers]);
  // With one signal down the check is partial, not blind: the working one still sees the coat come back.
  // The warning marks the cycle incomplete, so a missing coat is not taken for a delisting (see
  // evaluateWatch), and a source that stays broken is reported once as "partly working".
  return { offers, warnings: [...failures, ...(page.status === 'fulfilled' ? page.value.warnings : [])] };
}

async function readSearchPage(query, watch, client, store, token) {
  const grid = await client.searchGrid({ query, section: watch.section, token });
  const parsed = parseSearchGrid(grid, store);
  assertParsed(parsed.length, Object.keys(grid.components).length, `"${query}" araması`);
  const pagination = grid.context?.gridPaginationInfo;
  return { parsed, nextToken: pagination?.hasNextPage && pagination.token ? pagination.token : null };
}

/**
 * Reads up to MAX_SEARCH_PAGES pages of one query by following Zara's next-page token.
 * A failure on a later page keeps what the earlier pages showed and reports the gap as a warning.
 * @returns {Promise<{ offers: object[], warning: string | null }>}
 */
async function searchAllPages(query, watch, client, store) {
  const offers = [];
  let token;
  for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
    if (page > 1) await sleep(REQUEST_GAP_MS);
    let result;
    try {
      result = await readSearchPage(query, watch, client, store, token);
    } catch (error) {
      if (page === 1) throw error;
      return { offers, warning: `"${query}" ${page}. sayfa alınamadı: ${error.message}` };
    }
    offers.push(...result.parsed);
    if (result.nextToken === null) break;
    token = result.nextToken;
  }
  return { offers, warning: null };
}

async function collectSearchOffers(watch, client, store) {
  const lists = [];
  const warnings = [];
  for (const [index, query] of watch.queries.entries()) {
    if (index > 0) await sleep(REQUEST_GAP_MS);
    try {
      const { offers, warning } = await searchAllPages(query, watch, client, store);
      lists.push(offers);
      if (warning) warnings.push(warning);
    } catch (error) {
      warnings.push(`"${query}": ${error.message}`);
    }
  }
  if (lists.length === 0) throw new Error(warnings.join(' | '));

  const offers = mergeByKey(lists);
  // A broad catalogue search never comes back empty; zero results means something is wrong upstream.
  if (offers.length === 0) throw new Error('Arama hiç ürün döndürmedi (Zara yanıt biçimi değişmiş olabilir)');
  return { offers, warnings };
}

/** @returns {Promise<{ offers: object[], warnings: string[] }>} */
export function collectOffers(watch, client, store) {
  return watch.type === 'product' ? collectProductOffers(watch, client, store) : collectSearchOffers(watch, client, store);
}
