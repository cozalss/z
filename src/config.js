import { readFile } from 'node:fs/promises';

const DEFAULTS = Object.freeze({
  remindMinutes: 30,
  maxReminders: 8,
  failureThreshold: 3,
  heartbeatHours: 24,
  pollSeconds: 60,
  hotPollSeconds: 20,
  gapAlertMinutes: 60,
});

const MIN_POLL_SECONDS = 10; // below this we would hammer Zara and risk getting blocked
const MAX_POLL_SECONDS = 300; // above this the daemon's lock would look abandoned between refreshes

const WATCH_TYPES = new Set(['product', 'search']);
export const TELEGRAM_TOKEN_PATTERN = /^\d{5,}:[\w-]{30,}$/;

function fail(message) {
  throw new Error(`config.json hatalı: ${message}`);
}

function requireString(value, path) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${path} boş olmayan bir metin olmalı`);
  return value;
}

function requirePositiveNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail(`${path} pozitif bir sayı olmalı`);
  return value;
}

function integerSetting(raw, name, { min }) {
  const value = raw[name] ?? DEFAULTS[name];
  if (!Number.isInteger(value) || value < min) fail(`${name} en az ${min} olan bir tam sayı olmalı`);
  return value;
}

function optionalStringArray(value, path) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) fail(`${path} metin listesi olmalı`);
  return value;
}

function validateWatch(watch, index) {
  const path = `watches[${index}]`;
  if (!watch || typeof watch !== 'object') fail(`${path} bir nesne olmalı`);
  if (!WATCH_TYPES.has(watch.type)) fail(`${path}.type "product" ya da "search" olmalı`);

  if (watch.anyDiscount !== undefined && typeof watch.anyDiscount !== 'boolean') fail(`${path}.anyDiscount true ya da false olmalı`);

  const common = {
    id: requireString(watch.id, `${path}.id`),
    type: watch.type,
    label: requireString(watch.label, `${path}.label`),
    targetPrice: requirePositiveNumber(watch.targetPrice, `${path}.targetPrice`),
    anyDiscount: watch.anyDiscount === true,
    section: watch.section ?? 'WOMAN',
    sizes: optionalStringArray(watch.sizes, `${path}.sizes`),
    colorIncludesAny: optionalStringArray(watch.colorIncludesAny, `${path}.colorIncludesAny`),
    colorIds: optionalStringArray(watch.colorIds, `${path}.colorIds`),
    nameIncludesAll: optionalStringArray(watch.nameIncludesAll, `${path}.nameIncludesAll`),
    nameExcludes: optionalStringArray(watch.nameExcludes, `${path}.nameExcludes`),
  };

  if (watch.type === 'product') {
    if (!/^\d{8}$/.test(watch.seoId ?? '')) fail(`${path}.seoId 8 haneli olmalı (ör. "06318023")`);
    return { ...common, seoId: watch.seoId, ref: requireString(watch.ref, `${path}.ref`), slug: requireString(watch.slug, `${path}.slug`) };
  }

  const queries = optionalStringArray(watch.queries, `${path}.queries`);
  if (queries.length === 0) fail(`${path}.queries en az bir arama içermeli`);
  return { ...common, queries };
}

function validateNotify(notify = {}) {
  const ntfy = notify.ntfy ?? { enabled: false };
  if (ntfy.enabled) {
    requireString(ntfy.topic, 'notify.ntfy.topic');
    const server = parseUrl(requireString(ntfy.server, 'notify.ntfy.server'), 'notify.ntfy.server');
    if (server.protocol !== 'https:') fail('notify.ntfy.server https olmalı');
  }
  const telegram = notify.telegram ?? { enabled: false };
  if (telegram.enabled) {
    const source = telegram.source ?? 'config.local.json';
    if (!TELEGRAM_TOKEN_PATTERN.test(telegram.token ?? '')) fail(`notify.telegram.token BotFather biçiminde olmalı (123456:ABC...), kaynak: ${source}`);
    if (!/^-?\d+$/.test(String(telegram.chatId ?? ''))) fail(`notify.telegram.chatId sayı olmalı, kaynak: ${source}`);
  }
  const pushover = notify.pushover ?? { enabled: false };
  if (pushover.enabled) {
    requireString(pushover.token, 'notify.pushover.token');
    requireString(pushover.user, 'notify.pushover.user');
  }
  return {
    ntfy,
    telegram,
    pushover,
    windowsToast: notify.windowsToast !== false,
    toastMinPriority: notify.toastMinPriority ?? 4,
    openBrowserOnHit: notify.openBrowserOnHit !== false,
  };
}

function parseUrl(value, field) {
  try {
    return new URL(value);
  } catch {
    return fail(`${field} geçerli bir adres olmalı (https://...)`);
  }
}

function validateHealthcheckUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  const url = parseUrl(requireString(value, 'healthcheckUrl'), 'healthcheckUrl');
  if (url.protocol !== 'https:') fail('healthcheckUrl https olmalı');
  return url.toString();
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object') fail('kök bir nesne olmalı');
  const store = raw.store ?? {};
  requirePositiveNumber(store.id, 'store.id');
  for (const key of ['country', 'lang', 'language']) requireString(store[key], `store.${key}`);
  if (!Array.isArray(raw.watches) || raw.watches.length === 0) fail('watches en az bir kayıt içermeli');

  const watches = raw.watches.map(validateWatch);
  if (new Set(watches.map((watch) => watch.id)).size !== watches.length) fail('watches içindeki id değerleri benzersiz olmalı');

  const pollSeconds = raw.pollSeconds ?? DEFAULTS.pollSeconds;
  const hotPollSeconds = raw.hotPollSeconds ?? DEFAULTS.hotPollSeconds;
  for (const [name, value] of [['pollSeconds', pollSeconds], ['hotPollSeconds', hotPollSeconds]]) {
    if (requirePositiveNumber(value, name) < MIN_POLL_SECONDS) fail(`${name} en az ${MIN_POLL_SECONDS} olmalı`);
    if (value > MAX_POLL_SECONDS) fail(`${name} en fazla ${MAX_POLL_SECONDS} olmalı`);
  }

  return {
    store: { id: store.id, country: store.country, lang: store.lang, language: store.language },
    watches,
    notify: validateNotify(raw.notify),
    healthcheckUrl: validateHealthcheckUrl(raw.healthcheckUrl),
    pollSeconds,
    hotPollSeconds,
    remindMinutes: integerSetting(raw, 'remindMinutes', { min: 1 }),
    maxReminders: integerSetting(raw, 'maxReminders', { min: 0 }),
    failureThreshold: integerSetting(raw, 'failureThreshold', { min: 1 }),
    heartbeatHours: integerSetting(raw, 'heartbeatHours', { min: 1 }),
    gapAlertMinutes: integerSetting(raw, 'gapAlertMinutes', { min: 5 }),
  };
}

async function readJsonFile(path, { optional = false } = {}) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new Error(`Ayar dosyası okunamadı (${path}): ${error.message}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')); // Windows editors may add a byte order mark
  } catch (error) {
    throw new Error(`Ayar dosyası geçerli JSON değil (${path}): ${error.message}`);
  }
}

/**
 * Secrets never live in config.json (which may be in a public repository). They come from
 * config.local.json (git-ignored, written by telegram-setup) or, on a server, from environment
 * variables, which win over both files.
 */
export function mergeSecrets(raw, local, env) {
  const notify = { ...raw.notify };
  for (const [channel, settings] of Object.entries(local?.notify ?? {})) {
    notify[channel] = typeof settings === 'object' && settings !== null ? { ...notify[channel], ...settings } : settings;
  }
  // Secrets pasted into a web form often carry a stray space or newline.
  const envToken = env.ZARA_TELEGRAM_TOKEN?.trim();
  const envChatId = env.ZARA_TELEGRAM_CHAT_ID?.trim();
  // Half a Telegram setup, or a secret that is only whitespace, would silently switch the phone off.
  if (Boolean(env.ZARA_TELEGRAM_TOKEN || env.ZARA_TELEGRAM_CHAT_ID) && !(envToken && envChatId)) {
    throw new Error('ZARA_TELEGRAM_TOKEN ve ZARA_TELEGRAM_CHAT_ID ortam değişkenleri birlikte ve dolu verilmeli');
  }
  if (envToken && envChatId) {
    notify.telegram = { enabled: true, token: envToken, chatId: envChatId, source: 'ZARA_TELEGRAM_TOKEN / ZARA_TELEGRAM_CHAT_ID ortam değişkenleri' };
  }
  const healthcheckUrl = env.ZARA_HEALTHCHECK_URL?.trim() || local?.healthcheckUrl || raw.healthcheckUrl;
  return { ...raw, notify, healthcheckUrl };
}

export function localConfigPath(configPath) {
  return configPath.replace(/\.json$/, '.local.json');
}

export async function loadConfig(path, { env = process.env } = {}) {
  const raw = await readJsonFile(path);
  const local = await readJsonFile(localConfigPath(path), { optional: true });
  return validateConfig(mergeSecrets(raw, local, env));
}
