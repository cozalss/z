// Delivers events: phone push (Telegram, optionally ntfy and Pushover), Windows toast on this PC, and
// opening the product page in the default browser when the product becomes buyable.

import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HTTP_TIMEOUT_MS = 15_000;
const HTTP_ATTEMPTS = 2;
const LOCAL_COMMAND_TIMEOUT_MS = 20_000;
const TOAST_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'toast.ps1');
const ZARA_URL_PREFIX = 'https://www.zara.com/';
const PUSHOVER_URL = 'https://api.pushover.net/1/messages.json';
const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_SILENT_MAX_PRIORITY = 2; // heartbeats arrive without sound
// Pushover "emergency" keeps ringing every RETRY seconds until acknowledged, for up to EXPIRE seconds.
const PUSHOVER_EMERGENCY = Object.freeze({ priority: 2, retry: 30, expire: 3600 });
const PUSHOVER_PRIORITY_BY_EVENT = Object.freeze({ 5: 2, 4: 1, 3: 0, 2: -1, 1: -2 });

async function postWithRetry(fetchImpl, url, init, label) {
  let lastError;
  for (let attempt = 1; attempt <= HTTP_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { ...init, method: 'POST', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (response.ok) return;
      lastError = new Error(`${label} HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function postToNtfy({ ntfy, event, fetchImpl }) {
  const body = {
    topic: ntfy.topic,
    title: event.title,
    message: event.message,
    priority: event.priority,
    tags: event.tags ?? [],
    ...(event.url ? { click: event.url, actions: [{ action: 'view', label: 'Ürünü aç', url: event.url }] } : {}),
  };
  return postWithRetry(fetchImpl, ntfy.server, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 'ntfy');
}

/** Sends through the shopper's own Telegram bot. The token is part of the URL, so it is never logged. */
function postToTelegram({ telegram, event, fetchImpl }) {
  const body = {
    chat_id: telegram.chatId,
    text: `${event.title}\n\n${event.message}`,
    disable_notification: event.priority <= TELEGRAM_SILENT_MAX_PRIORITY,
    ...(event.url ? { reply_markup: { inline_keyboard: [[{ text: "Zara'da aç", url: event.url }]] } } : {}),
  };
  const url = `${TELEGRAM_API}/bot${telegram.token}/sendMessage`;
  return postWithRetry(fetchImpl, url, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 'Telegram');
}

function postToPushover({ pushover, event, fetchImpl }) {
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
  return postWithRetry(fetchImpl, PUSHOVER_URL, { body }, 'Pushover');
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

/** Opens the product page in the shopper's own default browser (no automation involved). */
function openInDefaultBrowser(url) {
  if (!url.startsWith(ZARA_URL_PREFIX)) return Promise.reject(new Error(`Zara adresi değil, açılmadı: ${url}`));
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
}) {
  const isWindows = platform === 'win32';

  const hasRemoteChannel = notify.telegram.enabled || notify.ntfy.enabled || notify.pushover.enabled;

  function remoteChannelsFor(event) {
    const channels = [];
    if (notify.telegram.enabled) {
      channels.push({ name: 'telegram', remote: true, run: () => postToTelegram({ telegram: notify.telegram, event, fetchImpl }) });
    }
    if (notify.ntfy.enabled) channels.push({ name: 'ntfy', remote: true, run: () => postToNtfy({ ntfy: notify.ntfy, event, fetchImpl }) });
    if (notify.pushover.enabled) {
      channels.push({ name: 'pushover', remote: true, run: () => postToPushover({ pushover: notify.pushover, event, fetchImpl }) });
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

  async function send(event, { remoteOnly = false } = {}) {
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
