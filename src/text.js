const TR_LOCALE = 'tr-TR';

/**
 * Lowercases with Turkish rules so "KISA" becomes "kısa" and "İNDİRİM" becomes "indirim".
 * Plain toLowerCase() would turn "KISA" into "kisa" and silently break every comparison.
 */
export function normalizeTr(value) {
  return String(value ?? '').toLocaleLowerCase(TR_LOCALE).normalize('NFC').trim();
}

export function formatTl(amount) {
  return `${amount.toLocaleString(TR_LOCALE, { maximumFractionDigits: 2 })} TL`;
}
