// Pure parsers that turn Zara JSON responses into a single normalized "offer" shape:
// { key, seoId, ref, name, color, colorId, price, oldPrice, season, url, sizes: [{ name, availability, price }] }
// Prices are in TL (Zara sends kuruş).

// Only values known to mean 'cannot be bought' are excluded. An availability value Zara introduces
// later is treated as buyable: a false alarm is cheaper than a missed one.
const NOT_BUYABLE_AVAILABILITY = new Set(['out_of_stock', 'coming_soon', 'back_soon']);

export function isBuyable(availability) {
  return !NOT_BUYABLE_AVAILABILITY.has(String(availability).toLowerCase());
}

const KURUS_PER_LIRA = 100;
const SEO_ID_DIGITS = 8;

/** A missing, malformed or zero price is no price: 0 TL would otherwise look like the best deal ever. */
function toLira(minorUnits) {
  const value = typeof minorUnits === 'string' && minorUnits.trim() !== '' ? Number(minorUnits) : minorUnits;
  return Number.isFinite(value) && value > 0 ? value / KURUS_PER_LIRA : null;
}

/** Zara's SEO ids are 8-digit strings ("06318023"). A number, or a lost leading zero, still means the same product. */
export function normalizeSeoId(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits === '' ? null : digits.padStart(SEO_ID_DIGITS, '0');
}

/**
 * Whether an offer's reference ("6318/023", or a longer form such as "6318/023/700") is the watched one.
 * Only the digits are compared, so a changed separator or a colour suffix cannot hide the product.
 */
export function sameRef(offerRef, watchRef) {
  const digitsOf = (ref) => String(ref ?? '').replace(/\D/g, '').replace(/^0+/, ''); // "06318/023" is "6318/023"
  const watchDigits = digitsOf(watchRef);
  return watchDigits !== '' && digitsOf(offerRef).startsWith(watchDigits);
}

/** "C06318023700000-I2025" -> "I2025" (I = kış, V = yaz). */
export function seasonOf(reference) {
  const match = /-([IV]\d{4})$/.exec(reference ?? '');
  return match ? match[1] : null;
}

/** Zara sends some keywords already percent-encoded ("kusakl%C4%B1"): only what is still unsafe is encoded. */
const encodeKeyword = (keyword) => String(keyword).replace(/[^A-Za-z0-9\-._~%]/gu, (character) => encodeURIComponent(character));

export function buildProductUrl(store, keyword, seoId, colorProductId) {
  const base = `https://www.zara.com/${store.country}/${store.lang}/${encodeKeyword(keyword)}-p${seoId}.html`;
  return colorProductId ? `${base}?v1=${colorProductId}` : base;
}

const PHOTO_WIDTH = 750; // wide enough to recognise the coat on a phone, small enough to send in a second
const ZARA_PHOTO_HOST = 'static.zara.net';

/** Zara's photo addresses carry a {width} placeholder. Only https photos on Zara's own CDN are kept. */
function photoUrl(template) {
  if (typeof template !== 'string') return null;
  const url = template.replace('{width}', String(PHOTO_WIDTH));
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === ZARA_PHOTO_HOST ? url : null;
  } catch {
    return null;
  }
}

/** The entries of a list Zara sends; anything else (a new shape, null entries) reads as no entries. */
const entriesOf = (value) => (Array.isArray(value) ? value.filter((entry) => entry !== null && typeof entry === 'object') : []);

/** The flat product shot ("-e1") shows the garment itself best; otherwise the first usable photo. */
function pagePhoto(color) {
  const photos = entriesOf(color.xmedia)
    .filter((media) => media.type === 'image')
    .map((media) => ({ flat: /-e1$/.test(media.name ?? ''), url: photoUrl(media.url) }))
    .filter((photo) => photo.url !== null);
  return (photos.find((photo) => photo.flat) ?? photos[0])?.url ?? null;
}

function cardPhoto(component) {
  const urls = entriesOf(component.media)
    .map((media) => media.asset)
    .filter((asset) => asset?.type === 'image')
    .map((asset) => photoUrl(asset.url));
  return urls.find((url) => url !== null) ?? null;
}

const hasId = (id) => id !== undefined && id !== null && String(id) !== '';

/** Parses `<product-url>?ajax=true`. Returns one offer per colour, [] when no product is present. */
export function parseProductPage(json, store) {
  const product = json?.product;
  const colors = product?.detail?.colors;
  if (!Array.isArray(colors)) return [];

  const seoId = normalizeSeoId(product.seo?.seoProductId);
  const keyword = product.seo?.keyword ?? '';

  return entriesOf(colors)
    .map((color, index) => {
      const sizes = entriesOf(color.sizes);
      // Normally the colour carries the price; should only its sizes carry one, the lowest of them stands in.
      const sizePrices = sizes.map((size) => toLira(size.price)).filter((value) => value !== null);
      const price = toLira(color.price) ?? (sizePrices.length > 0 ? Math.min(...sizePrices) : null);
      return {
        // A colour without an id must never share a key with another one: merging would fuse their stock.
        key: hasId(color.id) ? `${seoId}:${color.id}` : `${seoId}:renk-${index}`,
        seoId,
        ref: product.detail.displayReference ?? null,
        name: product.name ?? '',
        color: color.name ?? '',
        colorId: hasId(color.id) ? String(color.id) : '',
        price,
        oldPrice: toLira(color.oldPrice),
        season: seasonOf(color.reference),
        url: buildProductUrl(store, keyword, seoId, color.productId),
        imageUrl: pagePhoto(color),
        sizes: sizes.map((size) => ({
          name: String(size.name ?? ''),
          availability: size.availability ?? 'unknown',
          price: toLira(size.price) ?? price,
        })),
      };
    })
    .filter((offer) => offer.price !== null);
}

/** Parses the storefront search grid. Returns one offer per product colour. */
export function parseSearchGrid(json, store) {
  return Object.values(json?.components ?? {})
    .filter((component) => component?.identifier?.displayReference && component?.seo?.seoProductId)
    .map((component) => {
      const priceInfo = component.pricing?.price;
      const price = toLira(priceInfo?.current?.value) ?? toLira(priceInfo?.value);
      const { keyword = '', discernProductId } = component.seo;
      const seoId = normalizeSeoId(component.seo.seoProductId);
      return {
        key: `${seoId}:${component.color?.id ?? component.identifier.id}`,
        seoId,
        ref: component.identifier.displayReference,
        name: component.name ?? '',
        color: component.color?.name ?? '',
        colorId: String(component.color?.id ?? ''),
        price,
        oldPrice: toLira(priceInfo?.previous?.value),
        season: seasonOf(component.identifier.reference),
        url: buildProductUrl(store, keyword, seoId, discernProductId),
        imageUrl: cardPhoto(component),
        sizes: entriesOf(component.sizes).map((size) => ({
          name: String(size.nomenclature?.name ?? ''),
          availability: size.availability ?? 'unknown',
          price: toLira(size.pricing?.price?.current?.value) ?? price,
        })),
      };
    })
    .filter((offer) => offer.price !== null);
}
