// Thin HTTP client for the public Zara storefront JSON endpoints (no login, no browser).

const ZARA_HOST = 'www.zara.com';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECT_HOPS = 3;
const AJAX_REDIRECT_STATUS = 278; // Zara answers ajax requests with 278 + { location } instead of 30x
const GONE_STATUSES = new Set([404, 410]);
const REQUEST_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1_500;
// Zara's CDN rejects requests without a browser-like User-Agent (403).
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class ZaraHttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ZaraHttpError';
    this.status = status;
  }
}

function assertZaraUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== ZARA_HOST) {
    throw new ZaraHttpError(`Beklenmeyen yönlendirme adresi: ${parsed.origin}`, 0);
  }
  return parsed.toString();
}

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A rate limit or a server hiccup is often gone a moment later; a 403 block or a 410 is not. */
function isTransientStatus(status) {
  return status === 429 || status >= 500;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isObject = (value) => value !== null && typeof value === 'object';

export function createZaraClient({
  store,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  userAgent = BROWSER_USER_AGENT,
  retryDelayMs = RETRY_DELAY_MS,
}) {
  /** One request, retried once on a network error, a timeout, 429 or 5xx. */
  async function request(url) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await requestOnce(url);
        if (!isTransientStatus(result.status) || attempt >= REQUEST_ATTEMPTS) return result;
      } catch (error) {
        if (error instanceof ZaraHttpError || attempt >= REQUEST_ATTEMPTS) throw error;
      }
      await sleep(retryDelayMs);
    }
  }

  async function requestOnce(url) {
    const response = await fetchImpl(assertZaraUrl(url), {
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
        'Accept-Language': `${store.language},${store.lang};q=0.9`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, json: await readJson(response) };
  }

  /**
   * Fetches the product page JSON by its numeric SEO id (e.g. "06318023").
   * Returns { listed: false } when Zara reports the product as removed (404/410).
   */
  async function fetchProductPage({ slug, seoId }) {
    let url = `https://${ZARA_HOST}/${store.country}/${store.lang}/${slug}-p${seoId}.html?ajax=true`;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const { status, json } = await request(url);
      if (GONE_STATUSES.has(status)) {
        // Zara's own "removed" answer is its storefront JSON (it carries a viewName). A bot-protection
        // or error page with the same status is not proof that the product is gone, and must not be
        // read as a delisting.
        if (!isObject(json) || typeof json.viewName !== 'string') {
          throw new ZaraHttpError(`Ürün sayfası HTTP ${status} döndü ama yanıt Zara'nın değil (engelleme sayfası olabilir)`, status);
        }
        return { listed: false, json: null };
      }
      if (status === AJAX_REDIRECT_STATUS && json?.location) {
        // Zara may answer with a path ("/tr/tr/..."): it is resolved on Zara's host, and request()
        // still refuses anything that ends up off zara.com.
        try {
          url = new URL(String(json.location), `https://${ZARA_HOST}/`).href;
        } catch {
          throw new ZaraHttpError(`Ürün sayfası geçersiz bir adrese yönlendirdi: ${String(json.location).slice(0, 100)}`, status);
        }
        continue;
      }
      if (status !== 200) throw new ZaraHttpError(`Ürün sayfası HTTP ${status} döndü`, status);
      if (!json?.product) throw new ZaraHttpError('Ürün sayfası beklenen biçimde değil (product alanı yok)', status);
      return { listed: true, json };
    }
    throw new ZaraHttpError('Ürün sayfası çok fazla yönlendirme yaptı', AJAX_REDIRECT_STATUS);
  }

  /** @param {{ query: string, section?: string, token?: string }} input token = next-page token from a previous response */
  async function searchGrid({ query, section = 'WOMAN', token }) {
    const params = new URLSearchParams({ query, clientId: 'web-za', language: store.language, section, filter: '' });
    if (token) params.set('token', token);
    const url = `https://${ZARA_HOST}/api/storefront/2/stores/${store.id}/grids/search?${params}`;
    const { status, json } = await request(url);
    if (status !== 200) throw new ZaraHttpError(`Arama HTTP ${status} döndü`, status);
    if (!isObject(json) || !isObject(json.components)) {
      throw new ZaraHttpError('Arama yanıtı beklenen biçimde değil (components alanı yok)', status);
    }
    return json;
  }

  return { fetchProductPage, searchGrid };
}
