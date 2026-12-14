// Pure parsers that turn Zara JSON responses into a single normalized "offer" shape:
// { key, seoId, ref, name, color, colorId, price, oldPrice, season, url, sizes: [{ name, availability, price }] }
// Prices are in TL (Zara sends kuruş).

// Only values known to mean 'cannot be bought' are excluded. An availability value Zara introduces
// later is treated as buyable: a false alarm is cheaper than a missed one.
const NOT_BUYABLE_AVAILABILITY = new Set(['out_of_stock', 'coming_soon']);

export function isBuyable(availability) {
  return !NOT_BUYABLE_AVAILABILITY.has(availability);
}

const KURUS_PER_LIRA = 100;

function toLira(minorUnits) {
  const value = typeof minorUnits === 'string' && minorUnits.trim() !== '' ? Number(minorUnits) : minorUnits;
  return Number.isFinite(value) ? value / KURUS_PER_LIRA : null;
}

/** "C06318023700000-I2025" -> "I2025" (I = kış, V = yaz). */
export function seasonOf(reference) {
  const match = /-([IV]\d{4})$/.exec(reference ?? '');
  return match ? match[1] : null;
}

export function buildProductUrl(store, keyword, seoId, colorProductId) {
  const base = `https://www.zara.com/${store.country}/${store.lang}/${keyword}-p${seoId}.html`;
  return colorProductId ? `${base}?v1=${colorProductId}` : base;
}

/** Parses `<product-url>?ajax=true`. Returns one offer per colour, [] when no product is present. */
export function parseProductPage(json, store) {
  const product = json?.product;
  const colors = product?.detail?.colors;
  if (!Array.isArray(colors)) return [];

  const seoId = product.seo?.seoProductId ?? null;
  const keyword = product.seo?.keyword ?? '';

  return colors
    .map((color) => {
      const price = toLira(color.price);
      return {
        key: `${seoId}:${color.id}`,
        seoId,
        ref: product.detail.displayReference ?? null,
        name: product.name ?? '',
        color: color.name ?? '',
        colorId: String(color.id),
        price,
        oldPrice: toLira(color.oldPrice),
        season: seasonOf(color.reference),
        url: buildProductUrl(store, keyword, seoId, color.productId),
        sizes: (color.sizes ?? []).map((size) => ({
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
      const price = toLira(priceInfo?.current?.value);
      const { seoProductId: seoId, keyword = '', discernProductId } = component.seo;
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
        sizes: (component.sizes ?? []).map((size) => ({
          name: String(size.nomenclature?.name ?? ''),
          availability: size.availability ?? 'unknown',
          price: toLira(size.pricing?.price?.current?.value) ?? price,
        })),
      };
    })
    .filter((offer) => offer.price !== null);
}
