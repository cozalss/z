// Delivers events: phone push (Telegram, optionally ntfy and Pushover), Windows toast on this PC, and
// opening the product page in the default browser when the product becomes buyable.

import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BROWSER_USER_AGENT } from './zara-client.js';

const HTTP_TIMEOUT_MS = 10_000;
// Four attempts with a doubling wait (2, 4, 8 s): a Telegram blip of a quarter minute loses nothing.
const HTTP_ATTEMPTS = 4;
const RETRY_WAIT_MS = 2_000;
const MAX_RETRY_AFTER_MS = 10_000; // never wait longer than this for Telegram's 429 "retry_after"
const MAX_ERROR_DETAIL_LENGTH = 200;
const LOCAL_COMMAND_TIMEOUT_MS = 20_000;
const TOAST_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'toast.ps1');
const ZARA_URL_PREFIX = 'https://www.zara.com/';
const PUSHOVER_URL = 'https://api.pushover.net/1/messages.json';
const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_SILENT_MAX_PRIORITY = 2; // heartbeats arrive without sound
const TELEGRAM_BAD_REQUEST = 400;
const TELEGRAM_CAPTION_MAX_LENGTH = 1024; // a longer text cannot ride under a photo: it goes as a plain message
const ZARA_PHOTO_PREFIX = 'https://static.zara.net/';
const PHOTO_TIMEOUT_MS = 8_000;
const PHOTO_MAX_BYTES = 5 * 1024 * 1024; // Telegram takes photos up to 10 MB
// Pushover "emergency" keeps ringing every RETRY seconds until acknowledged, for up to EXPIRE seconds.
const PUSHOVER_EMERGENCY = Object.freeze({ priority: 2, retry: 30, expire: 3600 });
const PUSHOVER_PRIORITY_BY_EVENT = Object.freeze({ 5: 2, 4: 1, 3: 0, 2: -1, 1: -2 });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rate limits and server errors may pass; a rejected token or a blocked bot will not. */
function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

/**
 * Reads the service's own explanation (e.g. Telegram's "Forbidden: bot was blocked by the user")
 * and its requested back-off. The text never contains the token, which only lives in the URL.
 */
async function readErrorDetail(response) {
  try {
    const data = JSON.parse(await response.text());
    const description = data?.description ?? data?.error ?? data?.errors?.join?.(', ') ?? '';
    const retryAfterSeconds = Number(data?.parameters?.retry_after);
    return {
      description: String(description).slice(0, MAX_ERROR_DETAIL_LENGTH),
      retryAfterMs: Number.isFinite(retryAfterSeconds) ? Math.min(retryAfterSeconds * 1000, MAX_RETRY_AFTER_MS) : null,
    };
  } catch {
    return { description: '', retryAfterMs: null };
  }
}

/** Telegram can answer a request it did not carry out with HTTP 200 and { ok: false }. */
async function telegramRefusal(response) {
  try {
    const data = JSON.parse(await response.text());
    return data?.ok === true ? null : String(data?.description ?? 'ok:false').slice(0, MAX_ERROR_DETAIL_LENGTH);
  } catch {
    return 'yanıt JSON değil';
  }
}

/** @param {(response: Response) => Promise<string | null>} [refusalOf] reads a refusal hidden inside a 2xx answer */
async function postWithRetry(fetchImpl, url, init, label, retryDelayMs, refusalOf = null) {
  let lastError;
  for (let attempt = 1; attempt <= HTTP_ATTEMPTS; attempt += 1) {
    let waitMs = retryDelayMs * 2 ** (attempt - 1);
    try {
      const response = await fetchImpl(url, { ...init, method: 'POST', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (response.ok) {
        const refusal = refusalOf ? await refusalOf(response) : null;
        if (refusal === null) return;
        lastError = Object.assign(new Error(`${label} isteği reddetti: ${refusal}`), { status: response.status });
        break;
      }
      const detail = await readErrorDetail(response);
      lastError = Object.assign(new Error(`${label} HTTP ${response.status}${detail.description ? `: ${detail.description}` : ''}`), { status: response.status });
      if (!isRetryableStatus(response.status)) break;
      if (detail.retryAfterMs !== null) waitMs = Math.max(waitMs, detail.retryAfterMs);
    } catch (error) {
      lastError = new Error(`${label}: ${error.message}`); // network error or timeout: worth another try
    }
    if (attempt < HTTP_ATTEMPTS) await sleep(waitMs);
  }
  throw lastError;
}

function postToNtfy({ ntfy, event, fetchImpl, retryDelayMs }) {
  const body = {
    topic: ntfy.topic,
    title: event.title,
    message: event.message,
    priority: event.priority,
    tags: event.tags ?? [],
    ...(event.url ? { click: event.url, actions: [{ action: 'view', label: 'Ürünü aç', url: event.url }] } : {}),
  };
  return postWithRetry(fetchImpl, ntfy.server, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 'ntfy', retryDelayMs);
}

const openButton = (url) => ({ inline_keyboard: [[{ text: "Zara'da aç", url }]] });

/**
 * Fetches the product photo from Zara's CDN ourselves (Telegram's own fetcher may be turned away by it),
 * so it can be uploaded. Anything unexpected throws: the caller then sends the alert without a photo.
 */
async function downloadPhoto(fetchImpl, imageUrl) {
  const response = await fetchImpl(imageUrl, {
    headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: ZARA_URL_PREFIX },
    signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`fotoğraf HTTP ${response.status}`);
  const type = response.headers?.get?.('content-type') ?? '';
  if (!type.startsWith('image/')) throw new Error(`fotoğraf değil: ${type || 'türü yok'}`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > PHOTO_MAX_BYTES) throw new Error(`fotoğraf boyutu uygun değil: ${bytes.byteLength} bayt`);
  return new Blob([bytes], { type });
}

/** One attempt only: on any failure the alert goes as a text message, which has the full retry policy. */
async function sendTelegramPhoto({ telegram, event, caption, silent, fetchImpl }) {
  const form = new FormData();
  form.set('chat_id', String(telegram.chatId));
  form.set('caption', caption);
  form.set('disable_notification', String(silent));
  if (event.url) form.set('reply_markup', JSON.stringify(openButton(event.url)));
  form.set('photo', await downloadPhoto(fetchImpl, event.imageUrl), 'urun.jpg');
  const response = await fetchImpl(`${TELEGRAM_API}/bot${telegram.token}/sendPhoto`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const refusal = response.ok ? await telegramRefusal(response) : `HTTP ${response.status}`;
  if (refusal !== null) throw new Error(`Telegram fotoğrafı almadı: ${refusal}`);
}

const hasZaraPhoto = (event) => typeof event.imageUrl === 'string' && event.imageUrl.startsWith(ZARA_PHOTO_PREFIX);

/** Sends through the shopper's own Telegram bot. The token is part of the URL, so it is never logged. */
async function postToTelegram({ telegram, event, fetchImpl, retryDelayMs, logger }) {
  const url = `${TELEGRAM_API}/bot${telegram.token}/sendMessage`;
  const send = (body) =>
    postWithRetry(fetchImpl, url, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 'Telegram', retryDelayMs, telegramRefusal);
  const text = `${event.title}\n\n${event.message}`;
  const silent = event.priority <= TELEGRAM_SILENT_MAX_PRIORITY;
  if (hasZaraPhoto(event) && text.length <= TELEGRAM_CAPTION_MAX_LENGTH) {
    try {
      await sendTelegramPhoto({ telegram, event, caption: text, silent, fetchImpl });
      return;
    } catch (error) {
      // The photo is a nicety; the alert is not. (Should Telegram have shown the photo yet the answer got
      // lost, the alert arrives twice: better than not at all.)
      await logger?.warn?.(`Fotoğraflı bildirim olmadı, yazılı gönderiliyor: ${error.message}`);
    }
  }
  const plain = { chat_id: telegram.chatId, text, disable_notification: silent };
  if (!event.url) return send(plain);
  try {
    await send({ ...plain, reply_markup: openButton(event.url) });
  } catch (error) {
    // Telegram refuses the whole message when it dislikes the button (e.g. its URL): the alert itself
    // must still arrive, so it goes again without the button, the link in the text.
    if (error.status !== TELEGRAM_BAD_REQUEST) throw error;
    await send({ ...plain, text: `${text}\n\n${event.url}` });
  }
}

function postToPushover({ pushover, event, fetchImpl, retryDelayMs }) {
  const priority = PUSHOVER_PRIORITY_BY_EVENT[event.priority] ?? 0;
  const body = new URLSearchParams({
    token: pushover.token,
    user: pushover.user,
    title: event.title,
    message: event.message,
    priority: String(priority),
    ...(priority === PUSHOVER_EMERGENCY.priority
      ? { retry: String(PUSHOVER_EMERGENCY.retry), expire: String(PUSHOVER_EMERGENCY.expire) }
      : {}),
    ...(event.url ? { url: event.url, url_title: "Zara'da aç" } : {}),
  });
  return postWithRetry(fetchImpl, PUSHOVER_URL, { body }, 'Pushover', retryDelayMs);
}

function runLocalCommand(file, args, env) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: LOCAL_COMMAND_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve();
    });
  });
}

/** Text is passed through environment variables so no title or URL is ever parsed as a command. */
function showWindowsToast(event) {
  const env = { ...process.env, ZT_TITLE: event.title, ZT_MESSAGE: event.message, ZT_URL: event.url ?? '' };
  return runLocalCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', TOAST_SCRIPT], env);
}

const isZaraUrl = (url) => typeof url === 'string' && url.startsWith(ZARA_URL_PREFIX);

/** Opens the product page in the shopper's own default browser (no automation involved). */
function openInDefaultBrowser(url) {
  if (!isZaraUrl(url)) return Promise.reject(new Error(`Zara adresi değil, açılmadı: ${url}`));
  return runLocalCommand('rundll32.exe', ['url.dll,FileProtocolHandler', url], process.env);
}

/**
 * "Delivered" means the alert reached the shopper's phone: at least one remote channel succeeded.
 * A toast or a browser tab on this PC only counts when no remote channel is configured at all,
 * otherwise a failed push would be hidden by a toast nobody is sitting in front of.
 * @returns {{ hasRemoteChannel: boolean, send: (event: object, options?: { remoteOnly?: boolean }) => Promise<{ delivered: boolean, failed: string[] }> }}
 */
export function createNotifier({
  notify,
  logger,
  fetchImpl = fetch,
  showToast = showWindowsToast,
  openBrowser = openInDefaultBrowser,
  platform = process.platform,
  retryDelayMs = RETRY_WAIT_MS,
}) {
  const isWindows = platform === 'win32';

  const hasRemoteChannel = notify.telegram.enabled || notify.ntfy.enabled || notify.pushover.enabled;

  function remoteChannelsFor(event) {
    const channels = [];
    if (notify.telegram.enabled) {
      channels.push({ name: 'telegram', remote: true, run: () => postToTelegram({ telegram: notify.telegram, event, fetchImpl, retryDelayMs, logger }) });
    }
    if (notify.ntfy.enabled) channels.push({ name: 'ntfy', remote: true, run: () => postToNtfy({ ntfy: notify.ntfy, event, fetchImpl, retryDelayMs }) });
    if (notify.pushover.enabled) {
      channels.push({ name: 'pushover', remote: true, run: () => postToPushover({ pushover: notify.pushover, event, fetchImpl, retryDelayMs }) });
    }
    return channels;
  }

  function localChannelsFor(event) {
    if (!isWindows) return [];
    const channels = [];
    if (notify.windowsToast && event.priority >= notify.toastMinPriority) {
      channels.push({ name: 'windows', remote: false, run: () => showToast(event) });
    }
    if (notify.openBrowserOnHit && event.opensPage === true && event.url) {
      channels.push({ name: 'tarayıcı', remote: false, run: () => openBrowser(event.url) });
    }
    return channels;
  }

  async function send(rawEvent, { remoteOnly = false } = {}) {
    // Every link a channel shows (button, click target, browser tab) must lead to Zara and nowhere else.
    const event = { ...rawEvent, url: isZaraUrl(rawEvent.url) ? rawEvent.url : null };
    const skipLocal = remoteOnly && hasRemoteChannel; // without a remote channel the local ones are all there is
    const channels = [...remoteChannelsFor(event), ...(skipLocal ? [] : localChannelsFor(event))];
    const results = await Promise.allSettled(channels.map((channel) => channel.run()));
    const failed = [];
    let delivered = false;
    for (const [index, result] of results.entries()) {
      const channel = channels[index];
      if (result.status === 'rejected') {
        failed.push(channel.name);
        await logger.error(`Bildirim gönderilemedi (${channel.name}): ${result.reason?.message ?? result.reason}`);
      } else if (channel.remote || !hasRemoteChannel) {
        delivered = true;
      }
    }
    return { delivered, failed };
  }

  return { hasRemoteChannel, send };
}
