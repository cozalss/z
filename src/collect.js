// Gathers the current offers for one watch from Zara, using two independent signals for
// product watches (the product page and a search by reference) so one broken endpoint
// cannot hide a relisting.

import { isBuyable, normalizeSeoId, parseProductPage, parseSearchGrid, sameRef } from './parse.js';

const REQUEST_GAP_MS = 400;
const MAX_SEARCH_PAGES = 3; // 20 results per page; relevant matches rank at the top

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Per size, whichever copy says it can be bought, at the lower of the two prices. */
function combineSizes(first, second) {
  const sizes = new Map(first.map((size) => [size.name, size]));
  for (const size of second) {
    const known = sizes.get(size.name);
    sizes.set(
      size.name,
      known === undefined
        ? size
        : { name: size.name, availability: isBuyable(known.availability) ? known.availability : size.availability, price: Math.min(known.price, size.price) },
    );
  }
  return [...sizes.values()];
}

/**
 * Two copies of one offer (the fresh search card and the product page, which Zara's CDN may hold for
 * minutes) can disagree while a sale starts or stock moves. Whatever either copy says could mean
 * "buy now" is kept: a false alarm is cheaper than a missed one.
 */
function combineCopies(first, second) {
  const cheaper = second.price < first.price ? second : first;
  return {
    ...first,
    price: cheaper.price,
    oldPrice: cheaper.oldPrice ?? first.oldPrice ?? second.oldPrice,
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
  if (!page.listed) return [];
  const parsed = parseProductPage(page.json, store);
  assertParsed(parsed.length, 1, 'Ürün sayfası');
  const wanted = normalizeSeoId(watch.seoId);
  const matched = parsed.filter((offer) => offer.seoId === wanted);
  // The watched address shows some other product: a redirect to a successor, or a changed id format.
  // Reading that as "not listed" would hide the change, so it is reported instead.
  if (matched.length === 0) {
    throw new Error(`Ürün sayfası başka bir ürünü gösteriyor (${parsed[0].ref ?? '?'} ${parsed[0].name}); adres ya da Zara biçimi değişmiş olabilir`);
  }
  return matched;
}

function offersFromRefSearch(grid, watch, store) {
  const parsed = parseSearchGrid(grid, store);
  assertParsed(parsed.length, Object.keys(grid.components).length, 'Referans araması');
  return parsed.filter((offer) => sameRef(offer.ref, watch.ref));
}

async function collectProductOffers(watch, client, store) {
  const [page, search] = await Promise.allSettled([
    client.fetchProductPage({ slug: watch.slug, seoId: watch.seoId }).then((result) => offersFromPage(result, watch, store)),
    client.searchGrid({ query: watch.ref, section: watch.section }).then((grid) => offersFromRefSearch(grid, watch, store)),
  ]);
  const signals = [page, search];
  const failures = signals.filter((result) => result.status === 'rejected').map((result) => result.reason.message);
  if (failures.length === signals.length) throw new Error(failures.join(' | '));

  const offers = mergeByKey([search, page].filter((result) => result.status === 'fulfilled').map((result) => result.value));
  // With one signal down, "not listed" is not trustworthy: report an error instead of a false delisting.
  if (failures.length > 0 && offers.length === 0) throw new Error(`Kısmi hata, sonuç güvenilir değil: ${failures[0]}`);
  return { offers, warnings: failures };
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
