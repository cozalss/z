// Gathers the current offers for one watch from Zara, using two independent signals for
// product watches (the product page and a search by reference) so one broken endpoint
// cannot hide a relisting.

import { parseProductPage, parseSearchGrid } from './parse.js';

const REQUEST_GAP_MS = 400;
const MAX_SEARCH_PAGES = 3; // 20 results per page; relevant matches rank at the top

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mergeByKey(offerLists) {
  const merged = new Map();
  for (const offer of offerLists.flat()) {
    if (!merged.has(offer.key)) merged.set(offer.key, offer);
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
  return parsed.filter((offer) => offer.seoId === watch.seoId);
}

function offersFromRefSearch(grid, watch, store) {
  const parsed = parseSearchGrid(grid, store);
  assertParsed(parsed.length, Object.keys(grid.components).length, 'Referans araması');
  return parsed.filter((offer) => offer.ref === watch.ref);
}

async function collectProductOffers(watch, client, store) {
  const [page, search] = await Promise.allSettled([
    client.fetchProductPage({ slug: watch.slug, seoId: watch.seoId }).then((result) => offersFromPage(result, watch, store)),
    client.searchGrid({ query: watch.ref, section: watch.section }).then((grid) => offersFromRefSearch(grid, watch, store)),
  ]);
  const signals = [page, search];
  const failures = signals.filter((result) => result.status === 'rejected').map((result) => result.reason.message);
  if (failures.length === signals.length) throw new Error(failures.join(' | '));

  // The search grid is served fresh, while the product page can sit in Zara's CDN cache for ~10 minutes:
  // when both know an offer, the search copy (listed first) wins.
  const offers = mergeByKey([search, page].filter((result) => result.status === 'fulfilled').map((result) => result.value));
  // With one signal down, "not listed" is not trustworthy: report an error instead of a false delisting.
  if (failures.length > 0 && offers.length === 0) throw new Error(`Kısmi hata, sonuç güvenilir değil: ${failures[0]}`);
  return { offers, warnings: failures };
}

/** Reads up to MAX_SEARCH_PAGES pages of one query by following Zara's next-page token. */
async function searchAllPages(query, watch, client, store) {
  const offers = [];
  let token;
  for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
    if (page > 1) await sleep(REQUEST_GAP_MS);
    const grid = await client.searchGrid({ query, section: watch.section, token });
    const parsed = parseSearchGrid(grid, store);
    assertParsed(parsed.length, Object.keys(grid.components).length, `"${query}" araması`);
    offers.push(...parsed);
    const pagination = grid.context?.gridPaginationInfo;
    if (!pagination?.hasNextPage || !pagination.token) break;
    token = pagination.token;
  }
  return offers;
}

async function collectSearchOffers(watch, client, store) {
  const lists = [];
  const failures = [];
  for (const [index, query] of watch.queries.entries()) {
    if (index > 0) await sleep(REQUEST_GAP_MS);
    try {
      lists.push(await searchAllPages(query, watch, client, store));
    } catch (error) {
      failures.push(`"${query}": ${error.message}`);
    }
  }
  if (lists.length === 0) throw new Error(failures.join(' | '));

  const offers = mergeByKey(lists);
  // A broad catalogue search never comes back empty; zero results means something is wrong upstream.
  if (offers.length === 0) throw new Error('Arama hiç ürün döndürmedi (Zara yanıt biçimi değişmiş olabilir)');
  return { offers, warnings: failures };
}

/** @returns {Promise<{ offers: object[], warnings: string[] }>} */
export function collectOffers(watch, client, store) {
  return watch.type === 'product' ? collectProductOffers(watch, client, store) : collectSearchOffers(watch, client, store);
}
