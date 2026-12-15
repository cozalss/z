// Config validation, state persistence, the daemon lock and notification delivery.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { validateConfig } from '../src/config.js';
import { LOCK_STALE_MS, acquireLock, refreshLock } from '../src/lock.js';
import { createNotifier } from '../src/notify.js';
import { loadState, saveState } from '../src/state.js';
import { silentLogger } from './helpers.js';

const VALID = Object.freeze({
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  watches: [{ id: 'a', type: 'search', label: 'Arama', queries: ['kaban'], targetPrice: 590 }],
});

const EVENT = Object.freeze({ type: 'TARGET_HIT', priority: 5, tags: ['x'], title: 'Başlık İ', message: 'Mesaj', url: 'https://www.zara.com/tr/', opensPage: true });

const notifySettings = (overrides = {}) => ({
  ntfy: { enabled: true, server: 'https://ntfy.sh', topic: 'gizli' },
  telegram: { enabled: false },
  pushover: { enabled: false },
  windowsToast: false,
  toastMinPriority: 4,
  openBrowserOnHit: false,
  ...overrides,
});

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'zara-takip-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('applies defaults to a minimal valid config', () => {
  const config = validateConfig(VALID);

  assert.equal(config.pollSeconds, 60);
  assert.equal(config.watches[0].section, 'WOMAN');
  assert.deepEqual(config.watches[0].sizes, []);
  assert.equal(config.notify.ntfy.enabled, false);
  assert.equal(config.notify.pushover.enabled, false);
  assert.equal(config.notify.openBrowserOnHit, true);
  assert.equal(config.healthcheckUrl, null);
});

test('rejects invalid configs with a message naming the field', () => {
  const broken = (patch) => () => validateConfig({ ...VALID, ...patch });

  assert.throws(broken({ watches: [] }), /watches en az bir kayıt/);
  assert.throws(broken({ watches: [{ ...VALID.watches[0], targetPrice: 0 }] }), /targetPrice pozitif/);
  assert.throws(broken({ watches: [{ ...VALID.watches[0], queries: [] }] }), /queries en az bir arama/);
  assert.throws(broken({ watches: [{ id: 'p', type: 'product', label: 'x', targetPrice: 1, seoId: '6318023', ref: 'r', slug: 's' }] }), /seoId 8 haneli/);
  assert.throws(broken({ watches: [VALID.watches[0], VALID.watches[0]] }), /benzersiz/);
  assert.throws(broken({ pollSeconds: 2 }), /pollSeconds en az 10/);
  assert.throws(broken({ pollSeconds: 900 }), /pollSeconds en fazla 300/);
  assert.throws(broken({ failureThreshold: '6' }), /failureThreshold en az 1 olan bir tam sayı/);
  assert.throws(broken({ failureThreshold: 0 }), /failureThreshold/);
  assert.throws(broken({ remindMinutes: 'x' }), /remindMinutes/);
  assert.throws(broken({ maxReminders: -1 }), /maxReminders/);
  assert.throws(broken({ heartbeatHours: 0 }), /heartbeatHours/);
  assert.throws(broken({ notify: { ntfy: { enabled: true, server: 'http://ntfy.sh', topic: 't' } } }), /https olmalı/);
  assert.throws(broken({ notify: { ntfy: { enabled: true, server: 'https://ntfy.sh' } } }), /notify\.ntfy\.topic/);
  assert.throws(broken({ notify: { pushover: { enabled: true, token: 't' } } }), /notify\.pushover\.user/);
  assert.throws(broken({ healthcheckUrl: 'http://hc-ping.com/x' }), /healthcheckUrl https/);
  assert.throws(broken({ notify: { telegram: { enabled: true, token: 'yanlis', chatId: '1' } } }), /BotFather biçiminde/);
  assert.throws(broken({ notify: { telegram: { enabled: true, token: '123456:' + 'a'.repeat(35) } } }), /chatId sayı/);
});

test('round-trips state and starts empty when no file exists', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'nested', 'state.json');

    assert.deepEqual((await loadState(path)).state, { watches: {}, health: {} });
    await saveState(path, { watches: { hedef: { listed: true } }, health: { consecutiveFailures: 0 } });

    assert.deepEqual((await loadState(path)).state, { watches: { hedef: { listed: true } }, health: { consecutiveFailures: 0 } });
  });
});

test('sets a corrupt state file aside instead of crashing', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    await writeFile(path, '{"watches": {', 'utf8');

    const { state, warning } = await loadState(path);

    assert.deepEqual(state, { watches: {}, health: {} });
    assert.match(warning, /bozuktu/);
    assert.ok((await readdir(dir)).some((name) => name.startsWith('state.json.bozuk-')));
  });
});

test('lets only one live daemon hold the lock and takes over a dead one', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    const at = (now, pid, alive) => acquireLock(path, { pid, now, isAlive: () => alive });

    assert.deepEqual(await at(1000, 111, true), { acquired: true, ownerPid: 111 });
    assert.deepEqual(await at(2000, 222, true), { acquired: false, ownerPid: 111 });
    assert.deepEqual(await at(3000, 222, false), { acquired: true, ownerPid: 222 });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, 222);
  });
});

test('takes over a lock that stopped being refreshed even if its PID looks alive', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await acquireLock(path, { pid: 111, now: 0, isAlive: () => true });

    assert.equal((await acquireLock(path, { pid: 222, now: LOCK_STALE_MS - 1, isAlive: () => true })).acquired, false);
    assert.equal(await refreshLock(path, { pid: 111, now: LOCK_STALE_MS - 1 }), true);
    assert.equal((await acquireLock(path, { pid: 222, now: 2 * LOCK_STALE_MS, isAlive: () => true })).acquired, true);
    assert.equal(await refreshLock(path, { pid: 111, now: 2 * LOCK_STALE_MS + 1 }), false, 'the old owner must notice and stop');
  });
});

test('ignores an unreadable lock file', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await writeFile(path, '16232', 'utf8');

    assert.equal((await acquireLock(path, { pid: 222, now: 1, isAlive: () => true })).acquired, true);
  });
});

test('posts the event to ntfy as JSON with the click link', async () => {
  const requests = [];
  const notifier = createNotifier({
    notify: notifySettings(),
    logger: silentLogger,
    fetchImpl: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 200 }; },
  });

  assert.equal((await notifier.send(EVENT)).delivered, true);
  assert.equal(requests[0].url, 'https://ntfy.sh');
  assert.deepEqual(
    { topic: requests[0].body.topic, title: requests[0].body.title, priority: requests[0].body.priority, click: requests[0].body.click },
    { topic: 'gizli', title: 'Başlık İ', priority: 5, click: EVENT.url },
  );
});

test('a toast on the PC does not count as delivered when the phone push failed', async () => {
  const toasts = [];
  const notifier = createNotifier({
    notify: notifySettings({ windowsToast: true }),
    logger: silentLogger,
    platform: 'win32',
    retryDelayMs: 0,
    fetchImpl: async () => { throw new Error('ağ yok'); },
    showToast: async (event) => { toasts.push(event.title); },
  });

  const result = await notifier.send(EVENT);

  assert.deepEqual(toasts, ['Başlık İ'], 'the toast is still shown');
  assert.deepEqual(result, { delivered: false, failed: ['ntfy'] });
  assert.equal(notifier.hasRemoteChannel, true);
});

test('with no phone channel configured, the PC toast is the delivery', async () => {
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, windowsToast: true }),
    logger: silentLogger,
    platform: 'win32',
    showToast: async () => {},
  });

  assert.equal(notifier.hasRemoteChannel, false);
  assert.equal((await notifier.send(EVENT)).delivered, true);
  assert.equal((await notifier.send(EVENT, { remoteOnly: true })).delivered, true, 'local channels are all there is');
  assert.equal((await notifier.send({ ...EVENT, priority: 2 })).delivered, false, 'a heartbeat nobody received stays pending');
});

test('a phone-only retry skips the PC toast and the browser tab', async () => {
  const local = [];
  const notifier = createNotifier({
    notify: notifySettings({ windowsToast: true, openBrowserOnHit: true }),
    logger: silentLogger,
    platform: 'win32',
    fetchImpl: async () => ({ ok: true, status: 200 }),
    showToast: async () => { local.push('toast'); },
    openBrowser: async () => { local.push('browser'); },
  });

  assert.equal((await notifier.send(EVENT, { remoteOnly: true })).delivered, true);
  assert.deepEqual(local, []);
});

test('reports failure when every channel fails, and skips the toast for low-priority events', async () => {
  const toasts = [];
  const notifier = createNotifier({
    notify: notifySettings({ windowsToast: true }),
    logger: silentLogger,
    platform: 'win32',
    retryDelayMs: 0,
    fetchImpl: async () => ({ ok: false, status: 500 }),
    showToast: async (event) => { toasts.push(event.title); },
  });

  assert.equal((await notifier.send({ ...EVENT, priority: 2 })).delivered, false);
  assert.deepEqual(toasts, []);
});

test('sends a ring-until-acknowledged Pushover emergency for a max-priority alert', async () => {
  const requests = [];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, pushover: { enabled: true, token: 'app-token', user: 'user-key' } }),
    logger: silentLogger,
    fetchImpl: async (url, options) => { requests.push({ url, fields: Object.fromEntries(options.body) }); return { ok: true, status: 200 }; },
  });

  assert.equal((await notifier.send(EVENT)).delivered, true);
  assert.equal(requests[0].url, 'https://api.pushover.net/1/messages.json');
  assert.deepEqual(
    { priority: requests[0].fields.priority, retry: requests[0].fields.retry, expire: requests[0].fields.expire, url: requests[0].fields.url },
    { priority: '2', retry: '30', expire: '3600', url: EVENT.url },
  );

  await notifier.send({ ...EVENT, priority: 2 });
  assert.equal(requests[1].fields.priority, '-1');
  assert.equal(requests[1].fields.retry, undefined);
});

test('opens the product page on the PC only for events that ask for it', async () => {
  const opened = [];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, openBrowserOnHit: true }),
    logger: silentLogger,
    platform: 'win32',
    openBrowser: async (url) => { opened.push(url); },
  });

  await notifier.send(EVENT);
  await notifier.send({ ...EVENT, opensPage: false });
  await notifier.send({ ...EVENT, url: null });

  assert.deepEqual(opened, [EVENT.url]);
});

test('sends alerts to Telegram with an open-product button, and heartbeats silently', async () => {
  const requests = [];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    fetchImpl: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 200, text: async () => '{"ok":true}' }; },
  });

  assert.equal((await notifier.send(EVENT)).delivered, true);
  await notifier.send({ ...EVENT, priority: 2, url: null });

  assert.equal(requests[0].url, 'https://api.telegram.org/bot123456:abc/sendMessage');
  assert.equal(requests[0].body.chat_id, '42');
  assert.equal(requests[0].body.text, 'Başlık İ\n\nMesaj');
  assert.equal(requests[0].body.disable_notification, false);
  assert.deepEqual(requests[0].body.reply_markup, { inline_keyboard: [[{ text: "Zara'da aç", url: EVENT.url }]] });
  assert.equal(requests[1].body.disable_notification, true);
  assert.equal(requests[1].body.reply_markup, undefined);
});

test('pairs with the newest private chat that wrote to the bot', async () => {
  const { findPrivateChat } = await import('../src/telegram-setup.js');
  const updates = [
    { message: { chat: { id: 1, type: 'private' } } },
    { message: { chat: { id: -100, type: 'group' } } },
    { edited_message: { chat: { id: 9, type: 'private' } } },
    { message: { chat: { id: 7, type: 'private' } } },
  ];

  assert.equal(findPrivateChat(updates).id, 7);
  assert.equal(findPrivateChat([]), null);
});

test('takes secrets from config.local.json and lets environment variables win', async () => {
  const { mergeSecrets } = await import('../src/config.js');
  const local = { notify: { telegram: { enabled: true, token: '111111:' + 'a'.repeat(35), chatId: '1' } } };
  const env = { ZARA_TELEGRAM_TOKEN: '222222:' + 'b'.repeat(35), ZARA_TELEGRAM_CHAT_ID: '2' };

  const fromLocal = validateConfig(mergeSecrets(VALID, local, {}));
  const fromEnv = validateConfig(mergeSecrets(VALID, local, env));

  assert.equal(fromLocal.notify.telegram.chatId, '1');
  assert.equal(fromEnv.notify.telegram.chatId, '2');
  assert.equal(fromEnv.notify.telegram.token, env.ZARA_TELEGRAM_TOKEN);
  assert.throws(() => mergeSecrets(VALID, null, { ZARA_TELEGRAM_TOKEN: env.ZARA_TELEGRAM_TOKEN }), /birlikte/, 'half a setup is an error, not a silent off');
  assert.throws(() => mergeSecrets(VALID, null, { ...env, ZARA_TELEGRAM_CHAT_ID: ' \n' }), /birlikte/, 'a whitespace-only secret is an error');
  assert.equal(validateConfig(mergeSecrets(VALID, null, { ZARA_TELEGRAM_TOKEN: '', ZARA_TELEGRAM_CHAT_ID: '' })).notify.telegram.enabled, false);
});

test('a Telegram answer of HTTP 200 with ok:false is not a delivery', async () => {
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    retryDelayMs: 0,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"ok":false,"description":"Bad Request: chat not found"}' }),
  });

  assert.deepEqual(await notifier.send(EVENT), { delivered: false, failed: ['telegram'] });
});

test('a link that does not lead to Zara is dropped from every channel', async () => {
  const requests = [];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    fetchImpl: async (url, options) => { requests.push(JSON.parse(options.body)); return { ok: true, status: 200, text: async () => '{"ok":true}' }; },
  });

  await notifier.send({ ...EVENT, url: 'https://evil.example/zara' });

  assert.equal(requests[0].reply_markup, undefined);
});

test('accepts Zara colour codes in a watch', () => {
  const config = validateConfig({ ...VALID, watches: [{ ...VALID.watches[0], colorIds: ['700'] }] });
  assert.deepEqual(config.watches[0].colorIds, ['700']);
  assert.throws(() => validateConfig({ ...VALID, watches: [{ ...VALID.watches[0], colorIds: [700] }] }), /colorIds/);
});

test('does not retry a rejected Telegram message and keeps Telegram\'s reason', async () => {
  let calls = 0;
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    retryDelayMs: 0,
    fetchImpl: async () => { calls += 1; return { ok: false, status: 403, text: async () => '{"ok":false,"description":"Forbidden: bot was blocked by the user"}' }; },
  });
  const errors = [];
  const logging = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: { ...silentLogger, error: async (message) => { errors.push(message); } },
    retryDelayMs: 0,
    fetchImpl: async () => ({ ok: false, status: 403, text: async () => '{"description":"Forbidden: bot was blocked by the user"}' }),
  });

  assert.deepEqual(await notifier.send(EVENT), { delivered: false, failed: ['telegram'] });
  assert.equal(calls, 1);
  await logging.send(EVENT);
  assert.match(errors[0], /bot was blocked by the user/);
  assert.doesNotMatch(errors[0], /123456:abc/, 'the token never appears in a log line');
});

test('retries Telegram after a rate limit or a server error', async () => {
  const answers = [
    { ok: false, status: 429, text: async () => '{"ok":false,"parameters":{"retry_after":0}}' },
    { ok: false, status: 502, text: async () => 'Bad Gateway' },
    { ok: true, status: 200, text: async () => '{"ok":true,"result":{}}' },
  ];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    retryDelayMs: 0,
    fetchImpl: async () => answers.shift(),
  });

  assert.equal((await notifier.send(EVENT)).delivered, true);
  assert.equal(answers.length, 0);
});

test('trims pasted secrets and names their source when they are invalid', async () => {
  const { mergeSecrets } = await import('../src/config.js');
  const env = { ZARA_TELEGRAM_TOKEN: ` 222222:${'b'.repeat(35)}\n`, ZARA_TELEGRAM_CHAT_ID: ' 2 ' };

  const config = validateConfig(mergeSecrets(VALID, null, env));

  assert.equal(config.notify.telegram.token, `222222:${'b'.repeat(35)}`);
  assert.equal(config.notify.telegram.chatId, '2');
  assert.throws(() => validateConfig(mergeSecrets(VALID, null, { ...env, ZARA_TELEGRAM_TOKEN: 'bozuk' })), /kaynak: ZARA_TELEGRAM_TOKEN/);
});

test('the dead-man switch hears success, /fail, or nothing for a run that could not check Zara', async () => {
  const { pingHealthcheck } = await import('../src/healthcheck.js');
  const pinged = [];
  const fetchImpl = async (url) => { pinged.push(String(url)); return { ok: true, status: 200 }; };

  await pingHealthcheck('https://hc-ping.com/abc', 'success', silentLogger, fetchImpl);
  await pingHealthcheck('https://hc-ping.com/abc/', 'fail', silentLogger, fetchImpl);
  await pingHealthcheck('https://hc-ping.com/abc', 'skip', silentLogger, fetchImpl);
  await pingHealthcheck(null, 'success', silentLogger, fetchImpl);

  assert.deepEqual(pinged, ['https://hc-ping.com/abc', 'https://hc-ping.com/abc/fail']);
});

test('a failed ping is retried once and then only logged', async () => {
  const { pingHealthcheck } = await import('../src/healthcheck.js');
  const warnings = [];
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error('ağ yok'); };

  await pingHealthcheck('https://hc-ping.com/abc', 'success', { ...silentLogger, warn: async (message) => { warnings.push(message); } }, fetchImpl);

  assert.equal(calls, 2);
  assert.match(warnings[0], /ağ yok/);
});

test('on GitHub Actions the ping outcome is handed to the workflow step that runs after the state is saved', async () => {
  const { handOverPing } = await import('../src/healthcheck.js');
  await withTempDir(async (dir) => {
    const output = join(dir, 'github-output');

    assert.equal(await handOverPing('skip', { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: output }), true);
    assert.equal(await readFile(output, 'utf8'), 'ping=skip\n');
    assert.equal(await handOverPing('success', { GITHUB_OUTPUT: output }), false, 'without the flag the caller pings itself');
    await assert.rejects(handOverPing('maybe', { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: output }), /Bilinmeyen/);
  });
});

test('a log message is always one line, so Zara text cannot start a GitHub workflow command', async () => {
  const { toLogLine } = await import('../src/logger.js');

  assert.equal(toLogLine('ad\n::error::sahte\r\nson'), 'ad | ::error::sahte | son');
});

test('a state file whose parts have the wrong shape is repaired, a non-object root is set aside', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    await writeFile(path, JSON.stringify({ watches: { hedef: null, benzer: { listed: false } }, health: [] }), 'utf8');

    const repaired = await loadState(path);
    assert.deepEqual(repaired.state, { watches: { benzer: { listed: false } }, health: {} });
    assert.equal(repaired.warning, null);

    await writeFile(path, 'null', 'utf8');
    const reset = await loadState(path);
    assert.deepEqual(reset.state, { watches: {}, health: {} });
    assert.match(reset.warning, /bozuktu/);
  });
});

test('when Telegram refuses the button, the alert goes again without it, the link in the text', async () => {
  const requests = [];
  const notifier = createNotifier({
    notify: notifySettings({ ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } }),
    logger: silentLogger,
    retryDelayMs: 0,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return body.reply_markup
        ? { ok: false, status: 400, text: async () => '{"ok":false,"description":"Bad Request: wrong HTTP URL"}' }
        : { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });

  assert.equal((await notifier.send(EVENT)).delivered, true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].text, /https:\/\/www\.zara\.com\/tr\/$/);
});

const PHOTO_URL = 'https://static.zara.net/assets/public/aa/bb/06318023700-e1/06318023700-e1.jpg?ts=1&w=750';
const TELEGRAM_ON = { ntfy: { enabled: false }, telegram: { enabled: true, token: '123456:abc', chatId: '42' } };
const photoAnswer = (overrides = {}) => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'image/jpeg' }),
  arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer,
  ...overrides,
});
const telegramOk = { ok: true, status: 200, text: async () => '{"ok":true}' };

/** A fake network: Zara's CDN answers `photo`, Telegram's sendPhoto answers `sendPhoto`, sendMessage is accepted. */
function photoNetwork({ photo = photoAnswer(), sendPhoto = telegramOk } = {}) {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.startsWith('https://static.zara.net/')) return typeof photo === 'function' ? photo() : photo;
    if (url.endsWith('/sendPhoto')) return sendPhoto;
    return telegramOk;
  };
  return { requests, fetchImpl, paths: () => requests.map((request) => new URL(request.url).pathname.split('/').pop()) };
}

test('an alert with a product photo arrives as a photo, with its text, button and sound', async () => {
  const network = photoNetwork();
  const notifier = createNotifier({ notify: notifySettings(TELEGRAM_ON), logger: silentLogger, fetchImpl: network.fetchImpl, retryDelayMs: 0 });

  const result = await notifier.send({ ...EVENT, imageUrl: PHOTO_URL });

  assert.equal(result.delivered, true);
  assert.deepEqual(network.paths(), ['06318023700-e1.jpg', 'sendPhoto']);
  assert.match(network.requests[0].options.headers['User-Agent'], /Mozilla/, 'Zara\'s CDN wants a browser User-Agent');
  const form = network.requests[1].options.body;
  assert.equal(network.requests[1].url, 'https://api.telegram.org/bot123456:abc/sendPhoto');
  assert.equal(form.get('chat_id'), '42');
  assert.equal(form.get('caption'), 'Başlık İ\n\nMesaj');
  assert.equal(form.get('disable_notification'), 'false');
  assert.deepEqual(JSON.parse(form.get('reply_markup')), { inline_keyboard: [[{ text: "Zara'da aç", url: EVENT.url }]] });
  assert.equal(form.get('photo').size, 4);
  assert.equal(form.get('photo').type, 'image/jpeg');
});

test('whatever goes wrong with the photo, the alert still arrives as text', async () => {
  const cases = {
    'the CDN refuses the photo': { photo: photoAnswer({ ok: false, status: 403 }) },
    'the CDN answers a web page': { photo: photoAnswer({ headers: new Headers({ 'content-type': 'text/html' }) }) },
    'the photo is empty': { photo: photoAnswer({ arrayBuffer: async () => new ArrayBuffer(0) }) },
    'the CDN cannot be reached': { photo: () => { throw new Error('ECONNRESET'); } },
    'Telegram rejects the photo': { sendPhoto: { ok: false, status: 400, text: async () => '{"ok":false}' } },
    'Telegram says ok:false': { sendPhoto: { ok: true, status: 200, text: async () => '{"ok":false,"description":"bad"}' } },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const network = photoNetwork(setup);
    const warnings = [];
    const logger = { ...silentLogger, warn: async (message) => { warnings.push(message); } };
    const notifier = createNotifier({ notify: notifySettings(TELEGRAM_ON), logger, fetchImpl: network.fetchImpl, retryDelayMs: 0 });

    const result = await notifier.send({ ...EVENT, imageUrl: PHOTO_URL });

    assert.equal(result.delivered, true, name);
    assert.equal(network.paths().at(-1), 'sendMessage', name);
    const body = JSON.parse(network.requests.at(-1).options.body);
    assert.equal(body.text, 'Başlık İ\n\nMesaj', name);
    assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: "Zara'da aç", url: EVENT.url }]] }, name);
    assert.equal(warnings.length, 1, `${name}: the fallback is logged`);
  }
});

test('a photo is not tried for a text too long for a caption, nor from outside Zara\'s CDN', async () => {
  for (const event of [
    { ...EVENT, imageUrl: PHOTO_URL, message: 'x'.repeat(1100) },
    { ...EVENT, imageUrl: 'https://static.zara.net.evil.example/a.jpg' },
    { ...EVENT, imageUrl: 'http://static.zara.net/a.jpg' },
    { ...EVENT, imageUrl: null },
  ]) {
    const network = photoNetwork();
    const notifier = createNotifier({ notify: notifySettings(TELEGRAM_ON), logger: silentLogger, fetchImpl: network.fetchImpl, retryDelayMs: 0 });

    await notifier.send(event);

    assert.deepEqual(network.paths(), ['sendMessage'], String(event.imageUrl));
  }
});
