// Scenario tests for everything around the check: delivery (Telegram with and without a photo, ntfy,
// Pushover, the PC's own channels), the dead-man switch, the state and config files, the logger, the
// lock, the Telegram pairing script, and the entry point run end to end against a scripted fake network.
// Rules under test: an alert is never lost silently, a photo never costs an alert, a secret never
// reaches a log line or an error, and only a real repeated failure is reported as "fail".

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig, mergeSecrets, validateConfig } from '../src/config.js';
import { handOverPing, pingHealthcheck } from '../src/healthcheck.js';
import { acquireLock, refreshLock } from '../src/lock.js';
import { createLogger, toLogLine } from '../src/logger.js';
import { createNotifier } from '../src/notify.js';
import { loadState, saveState } from '../src/state.js';
import { silentLogger } from './helpers.js';

// ---------------------------------------------------------------------------------------------------
// Shared fixtures

const TOKEN = `123456789:SECRET${'k'.repeat(30)}`;
const SECRET_PART = TOKEN.split(':')[1];
const PRODUCT_URL = 'https://www.zara.com/tr/tr/kisa-suni-kurk-kaban-p06318023.html?v1=2';
const PHOTO_URL = 'https://static.zara.net/assets/public/aa/06318023700-e1/06318023700-e1.jpg?ts=1&w=750';
const ALERT = Object.freeze({
  type: 'TARGET_HIT',
  priority: 5,
  tags: ['rotating_light'],
  title: 'HEDEF FİYAT! 590 TL - SUNİ KÜRKLÜ KISA KABAN',
  message: 'Alınabilir beden: XL',
  url: PRODUCT_URL,
  opensPage: true,
});
const ALERT_TEXT = `${ALERT.title}\n\n${ALERT.message}`;
const BUTTON = { inline_keyboard: [[{ text: "Zara'da aç", url: PRODUCT_URL }]] };
const TIMEOUT = () => {
  throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
};

function channels({ telegram = true, ntfy = false, pushover = false, toast = false, browser = false } = {}) {
  return {
    telegram: telegram ? { enabled: true, token: TOKEN, chatId: '42' } : { enabled: false },
    ntfy: ntfy ? { enabled: true, server: 'https://ntfy.sh', topic: 'gizli-konu' } : { enabled: false },
    pushover: pushover ? { enabled: true, token: 'pushover-app-token', user: 'pushover-user-key' } : { enabled: false },
    windowsToast: toast,
    toastMinPriority: 4,
    openBrowserOnHit: browser,
  };
}

const reply = (status, body = '', headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});
const telegramOk = () => reply(200, { ok: true, result: {} });
const photoReply = (bytes = 8, type = 'image/jpeg') => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': type }),
  arrayBuffer: async () => new ArrayBuffer(bytes),
});

/** Answers in the given order, the last one for every later call. A function answer is called (it may throw). */
function inOrder(...answers) {
  let next = 0;
  return () => {
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    return typeof answer === 'function' ? answer() : answer;
  };
}

function targetOf(url) {
  const { hostname, pathname } = new URL(url);
  if (hostname === 'api.telegram.org') return pathname.split('/').pop();
  return { 'static.zara.net': 'photo', 'ntfy.sh': 'ntfy', 'api.pushover.net': 'pushover' }[hostname] ?? hostname;
}

function recordingLogger() {
  const lines = [];
  const at = (level) => async (message) => {
    lines.push(`[${level}] ${message}`);
  };
  return { lines, logger: { info: at('info'), warn: at('warn'), error: at('error') } };
}

/** A notifier on a fake network; `answer(request)` answers every request, all of which are kept. */
function notifierFor(answer, { notify = channels(), ...options } = {}) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const request = { url: String(input), init, target: targetOf(String(input)) };
    requests.push(request);
    return answer(request);
  };
  const { lines, logger } = recordingLogger();
  const notifier = createNotifier({ notify, logger, fetchImpl, retryDelayMs: 0, platform: 'linux', ...options });
  return { notifier, lines, requests, targets: () => requests.map((request) => request.target) };
}

/** Zara's CDN and Telegram's two send methods, each with its own answers. */
function photoNotifier(routes = {}) {
  const answers = { photo: () => photoReply(), sendPhoto: telegramOk, sendMessage: telegramOk, ...routes };
  return notifierFor((request) => answers[request.target]());
}

const jsonBody = (request) => JSON.parse(request.init.body);
const settle = async () => {
  for (let round = 0; round < 10; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

function assertNoSecret(text, context = '') {
  assert.equal(text.includes(SECRET_PART), false, `the Telegram token leaked ${context}`);
}

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'zara-scn-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const exists = (path) => stat(path).then(() => true, () => false);

// ---------------------------------------------------------------------------------------------------
// Telegram delivery

test('Telegram: a server error is retried and the alert arrives on the next attempt', async () => {
  const { notifier, requests } = notifierFor(inOrder(reply(500, 'Internal Server Error'), telegramOk()));

  const result = await notifier.send(ALERT);

  assert.deepEqual(result, { delivered: true, failed: [] });
  assert.equal(requests.length, 2);
});

test('Telegram: a dropped connection (ECONNRESET) is retried', async () => {
  const reset = () => {
    throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  };
  const { notifier, requests } = notifierFor(inOrder(reset, reset, telegramOk()));

  assert.equal((await notifier.send(ALERT)).delivered, true);
  assert.equal(requests.length, 3);
});

test('Telegram: a timeout on every attempt gives up after four bounded attempts and says why, without the token', async () => {
  const { notifier, requests, lines } = notifierFor(TIMEOUT);

  const result = await notifier.send(ALERT);

  assert.deepEqual(result, { delivered: false, failed: ['telegram'] });
  assert.equal(requests.length, 4);
  assert.ok(requests.every((request) => request.init.signal instanceof AbortSignal), 'no attempt can hang');
  assert.match(lines.join('\n'), /\(telegram\): Telegram: The operation was aborted due to timeout/);
  assertNoSecret(lines.join('\n'));
});

test('Telegram: a rejected token, a blocked bot or an unknown bot is not retried and its reason is logged', async () => {
  for (const [status, description] of [[401, 'Unauthorized'], [403, 'Forbidden: bot was blocked by the user'], [404, 'Not Found']]) {
    const { notifier, requests, lines } = notifierFor(inOrder(reply(status, { ok: false, error_code: status, description })));

    const result = await notifier.send(ALERT);

    assert.deepEqual(result, { delivered: false, failed: ['telegram'] }, String(status));
    assert.equal(requests.length, 1, `${status}: one request, no resend without the button either`);
    assert.ok(lines.join('\n').includes(`Telegram HTTP ${status}: ${description}`), String(status));
  }
});

test("Telegram: a rate limit waits as long as Telegram's retry_after asks", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { notifier, requests } = notifierFor(inOrder(reply(429, { ok: false, error_code: 429, parameters: { retry_after: 3 } }), telegramOk()));

  const sending = notifier.send(ALERT);
  await settle();
  t.mock.timers.tick(2_999);
  await settle();
  const beforeTheWait = requests.length;
  t.mock.timers.tick(1);
  await settle();

  assert.equal(beforeTheWait, 1, 'no second try before 3 s');
  assert.equal(requests.length, 2);
  assert.equal((await sending).delivered, true);
});

test('Telegram: a retry_after of an hour is capped at 10 s, so one rate limit cannot stall the check', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { notifier, requests } = notifierFor(inOrder(reply(429, { ok: false, parameters: { retry_after: 3600 } }), telegramOk()));

  const sending = notifier.send(ALERT);
  await settle();
  t.mock.timers.tick(9_999);
  await settle();
  const beforeTheCap = requests.length;
  t.mock.timers.tick(1);
  await settle();

  assert.equal(beforeTheCap, 1);
  assert.equal(requests.length, 2);
  assert.equal((await sending).delivered, true);
});

test('Telegram: without retry_after the waits double (2, 4, 8 s), so a blip of a quarter minute loses nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const notifier = createNotifier({
    notify: channels(),
    logger: silentLogger,
    platform: 'linux',
    fetchImpl: async () => {
      requests.push(1);
      return requests.length < 4 ? reply(502, 'Bad Gateway') : telegramOk();
    },
  });

  const sending = notifier.send(ALERT);
  await settle();
  const countAfter = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
    return requests.length;
  };
  const counts = [await countAfter(1_999), await countAfter(1), await countAfter(3_999), await countAfter(1), await countAfter(7_999), await countAfter(1)];

  assert.deepEqual(counts, [1, 2, 2, 3, 3, 4]);
  assert.equal((await sending).delivered, true);
});

test('Telegram: an HTTP 200 answer that is not JSON (a proxy page) is not counted as delivered', async () => {
  const { notifier, lines } = notifierFor(inOrder(reply(200, '<html>captive portal</html>')));

  assert.deepEqual(await notifier.send(ALERT), { delivered: false, failed: ['telegram'] });
  assert.match(lines.join('\n'), /yanıt JSON değil/);
});

test('Telegram: when the button is refused, the resend without it still has the full retry policy', async () => {
  let plainAttempts = 0;
  const { notifier, requests } = notifierFor((request) => {
    if (jsonBody(request).reply_markup) return reply(400, { ok: false, description: 'Bad Request: BUTTON_URL_INVALID' });
    plainAttempts += 1;
    return plainAttempts === 1 ? reply(429, { ok: false, parameters: { retry_after: 0 } }) : telegramOk();
  });

  assert.equal((await notifier.send(ALERT)).delivered, true);
  assert.equal(requests.length, 3);
  assert.equal(jsonBody(requests[2]).text, `${ALERT_TEXT}\n\n${PRODUCT_URL}`, 'the link moves into the text');
});

test('Telegram: a message without a link that Telegram refuses is not sent twice', async () => {
  const { notifier, requests } = notifierFor(inOrder(reply(400, { ok: false, description: 'Bad Request: chat not found' })));

  assert.deepEqual(await notifier.send({ ...ALERT, url: null }), { delivered: false, failed: ['telegram'] });
  assert.equal(requests.length, 1);
});

test('Telegram: a message too long for Telegram is reported as not delivered, never as sent', async () => {
  const { notifier, requests, lines } = notifierFor(inOrder(reply(400, { ok: false, description: 'Bad Request: message is too long' })));

  const result = await notifier.send({ ...ALERT, message: 'ş'.repeat(5_000) });

  assert.deepEqual(result, { delivered: false, failed: ['telegram'] });
  assert.equal(requests.length, 2, 'once with the button, once without');
  assert.match(lines.join('\n'), /message is too long/);
});

test('Telegram: Turkish letters and emoji arrive exactly as written', async () => {
  const { notifier, requests } = notifierFor(telegramOk);

  await notifier.send({ ...ALERT, title: 'İĞÜŞÖÇ ığüşöç 🧥🔥', message: 'Beden: XL · 1.299,90 TL ✅' });

  assert.equal(jsonBody(requests[0]).text, 'İĞÜŞÖÇ ığüşöç 🧥🔥\n\nBeden: XL · 1.299,90 TL ✅');
});

test('Telegram: status notes (priority 2 and below) arrive silently, everything from priority 3 rings', async () => {
  const { notifier, requests } = notifierFor(telegramOk);

  for (const priority of [1, 2, 3, 4, 5]) await notifier.send({ ...ALERT, url: null, priority });

  assert.deepEqual(requests.map((request) => jsonBody(request).disable_notification), [true, true, false, false, false]);
});

test("Telegram: an overlong error description is cut to 200 characters in the log", async () => {
  const { notifier, lines } = notifierFor(inOrder(reply(403, { ok: false, description: `Forbidden: ${'x'.repeat(1_000)}` })));

  await notifier.send({ ...ALERT, url: null });

  const reason = lines.find((line) => line.startsWith('[error]')).split('Telegram HTTP 403: ')[1];
  assert.equal(reason.length, 200);
});

test('a link that does not lead to www.zara.com is dropped from Telegram, ntfy and Pushover alike', async () => {
  const foreign = ['https://www.zara.com.evil.example/tr/', 'http://www.zara.com/tr/', 'https://evil.example/?u=https://www.zara.com/', 'javascript:alert(1)//https://www.zara.com/', '', undefined];
  for (const url of foreign) {
    const { notifier, requests } = notifierFor((request) => (request.target === 'sendMessage' ? telegramOk() : reply(200, '{}')), {
      notify: channels({ ntfy: true, pushover: true }),
    });

    const result = await notifier.send({ ...ALERT, url });

    const byTarget = Object.fromEntries(requests.map((request) => [request.target, request]));
    assert.equal(result.delivered, true, String(url));
    assert.equal(jsonBody(byTarget.sendMessage).reply_markup, undefined, `Telegram button for ${url}`);
    assert.equal(jsonBody(byTarget.ntfy).click, undefined, `ntfy click for ${url}`);
    assert.equal(jsonBody(byTarget.ntfy).actions, undefined, `ntfy action for ${url}`);
    assert.equal(Object.fromEntries(byTarget.pushover.init.body).url, undefined, `Pushover link for ${url}`);
  }
});

test('the Telegram token never appears in a log line, whatever goes wrong', async () => {
  const failures = {
    'a rejected token': () => reply(401, { ok: false, description: 'Unauthorized' }),
    'a rate limit to the end': () => reply(429, { ok: false, parameters: { retry_after: 0 } }),
    'a server that stays down': () => reply(503, 'Service Unavailable'),
    'a network error': () => {
      throw new TypeError('fetch failed');
    },
    'a timeout': TIMEOUT,
    'a refusal inside HTTP 200': () => reply(200, { ok: false, description: 'Bad Request: chat not found' }),
    'an answer that is not JSON': () => reply(200, 'gateway'),
  };
  for (const [name, failure] of Object.entries(failures)) {
    const { notifier, lines } = notifierFor((request) => (request.target === 'photo' ? photoReply() : failure()));

    const result = await notifier.send({ ...ALERT, imageUrl: PHOTO_URL });

    assert.equal(result.delivered, false, name);
    assert.ok(lines.length >= 2, `${name}: the photo fallback and the failure are both logged`);
    assertNoSecret(lines.join('\n'), `(${name})`);
  }
});

// ---------------------------------------------------------------------------------------------------
// The photo path

test('photo: a caption of exactly 1024 characters rides under the photo, 1025 goes as text', async () => {
  const sized = (length) => ({ ...ALERT, imageUrl: PHOTO_URL, title: 'T', message: 'ş'.repeat(length - 3) }); // "T" + "\n\n" + message
  const exact = photoNotifier();
  const over = photoNotifier();

  await exact.notifier.send(sized(1024));
  await over.notifier.send(sized(1025));

  assert.deepEqual(exact.targets(), ['photo', 'sendPhoto']);
  assert.equal(exact.requests[1].init.body.get('caption').length, 1024);
  assert.deepEqual(over.targets(), ['sendMessage']);
});

test('photo: a CDN that times out costs only the photo; the alert arrives as text with its button', async () => {
  const { notifier, requests, targets, lines } = photoNotifier({ photo: TIMEOUT });

  const result = await notifier.send({ ...ALERT, imageUrl: PHOTO_URL });

  assert.equal(result.delivered, true);
  assert.deepEqual(targets(), ['photo', 'sendMessage']);
  assert.ok(requests[0].init.signal instanceof AbortSignal, 'the download is bounded in time');
  assert.deepEqual(jsonBody(requests[1]).reply_markup, BUTTON);
  assert.match(lines.join('\n'), /yazılı gönderiliyor: The operation was aborted due to timeout/);
});

test('photo: the download is tried only once, so a broken CDN never delays the alert', async () => {
  const { notifier, targets } = photoNotifier({ photo: () => reply(503, 'Service Unavailable') });

  assert.equal((await notifier.send({ ...ALERT, imageUrl: PHOTO_URL })).delivered, true);
  assert.deepEqual(targets(), ['photo', 'sendMessage']);
});

test('photo: a picture over 5 MB is not uploaded, one of exactly 5 MB is', async () => {
  const limit = 5 * 1024 * 1024;
  const tooBig = photoNotifier({ photo: () => photoReply(limit + 1) });
  const atLimit = photoNotifier({ photo: () => photoReply(limit) });

  await tooBig.notifier.send({ ...ALERT, imageUrl: PHOTO_URL });
  await atLimit.notifier.send({ ...ALERT, imageUrl: PHOTO_URL });

  assert.deepEqual(tooBig.targets(), ['photo', 'sendMessage']);
  assert.deepEqual(atLimit.targets(), ['photo', 'sendPhoto']);
  assert.equal(atLimit.requests[1].init.body.get('photo').size, limit);
});

test('photo: when Telegram cannot take the photo, the text alert keeps the full retry policy', async () => {
  const { notifier, requests, targets } = photoNotifier({
    sendPhoto: () => {
      throw new TypeError('fetch failed');
    },
    sendMessage: inOrder(reply(502, 'Bad Gateway'), telegramOk()),
  });

  assert.equal((await notifier.send({ ...ALERT, imageUrl: PHOTO_URL })).delivered, true);
  assert.deepEqual(targets(), ['photo', 'sendPhoto', 'sendMessage', 'sendMessage']);
  assert.ok(requests[1].init.signal instanceof AbortSignal, 'the upload is bounded in time');
});

test('photo: an upload answered with something that is not JSON falls back to text', async () => {
  const { notifier, targets } = photoNotifier({ sendPhoto: () => reply(200, 'gateway') });

  assert.equal((await notifier.send({ ...ALERT, imageUrl: PHOTO_URL })).delivered, true);
  assert.deepEqual(targets(), ['photo', 'sendPhoto', 'sendMessage']);
});

test('photo: a silent status note with a photo stays silent, and without a link it has no button', async () => {
  const { notifier, requests } = photoNotifier();

  await notifier.send({ ...ALERT, priority: 2, url: null, imageUrl: PHOTO_URL });

  const form = requests[1].init.body;
  assert.equal(form.get('disable_notification'), 'true');
  assert.equal(form.has('reply_markup'), false);
});

test('photo: when both the photo and the text fail, the alert is reported undelivered, not hidden by the photo try', async () => {
  const blocked = () => reply(403, { ok: false, description: 'Forbidden: bot was blocked by the user' });
  const { notifier, lines } = photoNotifier({ sendPhoto: blocked, sendMessage: blocked });

  const result = await notifier.send({ ...ALERT, imageUrl: PHOTO_URL });

  assert.deepEqual(result, { delivered: false, failed: ['telegram'] });
  assert.equal(lines.filter((line) => line.startsWith('[warn]')).length, 1, 'the photo fallback');
  assert.equal(lines.filter((line) => line.startsWith('[error]')).length, 1, 'the lost alert');
});

// ---------------------------------------------------------------------------------------------------
// Several channels

test('channels: Telegram down but ntfy up still counts as delivered, and Telegram is named as failed', async () => {
  const { notifier } = notifierFor((request) => (request.target === 'ntfy' ? reply(200, '{}') : reply(403, { ok: false })), {
    notify: channels({ ntfy: true }),
  });

  assert.deepEqual(await notifier.send(ALERT), { delivered: true, failed: ['telegram'] });
});

test('channels: when every phone channel fails, the alert is not delivered and each failure is named', async () => {
  const { notifier, lines } = notifierFor(
    (request) => {
      if (request.target === 'ntfy') return reply(500, 'down');
      if (request.target === 'pushover') throw new TypeError('fetch failed');
      return reply(403, { ok: false, description: 'Forbidden' });
    },
    { notify: channels({ ntfy: true, pushover: true }) },
  );

  assert.deepEqual(await notifier.send(ALERT), { delivered: false, failed: ['telegram', 'ntfy', 'pushover'] });
  assert.equal(lines.filter((line) => line.startsWith('[error]')).length, 3);
});

test('channels: a failed PC toast or browser tab never turns a delivered phone alert into a lost one', async () => {
  const { notifier } = notifierFor(telegramOk, {
    notify: channels({ toast: true, browser: true }),
    platform: 'win32',
    showToast: async () => {
      throw new Error('bildirim merkezi kapalı');
    },
    openBrowser: async () => {
      throw new Error('tarayıcı yok');
    },
  });

  assert.deepEqual(await notifier.send(ALERT), { delivered: true, failed: ['windows', 'tarayıcı'] });
});

test('channels: off Windows the toast and the browser are never tried, so with no phone channel nothing counts as delivered', async () => {
  const local = [];
  const { notifier } = notifierFor(telegramOk, {
    notify: channels({ telegram: false, toast: true, browser: true }),
    platform: 'linux',
    showToast: async () => local.push('toast'),
    openBrowser: async () => local.push('browser'),
  });

  assert.equal(notifier.hasRemoteChannel, false);
  assert.deepEqual(await notifier.send(ALERT), { delivered: false, failed: [] }, 'kept for a retry, not silently dropped');
  assert.deepEqual(local, []);
});

test('channels: a Pushover rejection is not retried, and its reason is logged but its keys are not', async () => {
  const { notifier, requests, lines } = notifierFor(inOrder(reply(400, { status: 0, errors: ['user identifier is invalid'] })), {
    notify: channels({ telegram: false, pushover: true }),
  });

  assert.deepEqual(await notifier.send(ALERT), { delivered: false, failed: ['pushover'] });
  assert.equal(requests.length, 1);
  assert.match(lines.join('\n'), /Pushover HTTP 400: user identifier is invalid/);
  assert.doesNotMatch(lines.join('\n'), /pushover-app-token|pushover-user-key/);
});

test('channels: the real toast and browser launchers fail cleanly when their program cannot be found', async () => {
  const emptyBin = await mkdtemp(join(tmpdir(), 'zara-scn-bin-'));
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin; // nothing can start: no toast and no browser tab on the machine running the tests
    const { notifier, lines } = notifierFor(telegramOk, { notify: channels({ toast: true, browser: true }), platform: 'win32' });

    const result = await notifier.send(ALERT);

    assert.deepEqual(result, { delivered: true, failed: ['windows', 'tarayıcı'] });
    assert.match(lines.join('\n'), /\(windows\): .*ENOENT/);
    assert.match(lines.join('\n'), /\(tarayıcı\): .*ENOENT/);
  } finally {
    process.env.PATH = savedPath;
    await rm(emptyBin, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Dead-man switch

test('dead-man switch: a /fail report keeps the query string of the check address', async () => {
  const pinged = [];

  await pingHealthcheck('https://hc-ping.com/abc?rid=7', 'fail', silentLogger, async (url) => {
    pinged.push(String(url));
    return reply(200);
  });

  assert.deepEqual(pinged, ['https://hc-ping.com/abc/fail?rid=7']);
});

test('dead-man switch: an unreachable service never throws, and the warning does not reveal the check address', async () => {
  const { lines, logger } = recordingLogger();

  await assert.doesNotReject(pingHealthcheck('https://hc-ping.com/5e3f-gizli-uuid', 'success', logger, async () => {
    throw new TypeError('fetch failed');
  }));

  assert.equal(lines.length, 1);
  assert.match(lines[0], /Sağlık pingi gönderilemedi: fetch failed/);
  assert.doesNotMatch(lines[0], /gizli-uuid/);
});

test('dead-man switch: a server error is retried once, and a success on the retry is silent', async () => {
  const { lines, logger } = recordingLogger();
  const answers = inOrder(reply(503), reply(200));
  let calls = 0;

  await pingHealthcheck('https://hc-ping.com/abc', 'success', logger, async () => {
    calls += 1;
    return answers();
  });

  assert.equal(calls, 2);
  assert.deepEqual(lines, []);
});

test('dead-man switch: two refusals in a row are only logged, with the HTTP status', async () => {
  const { lines, logger } = recordingLogger();

  await pingHealthcheck('https://hc-ping.com/abc', 'fail', logger, async () => reply(404));

  assert.deepEqual(lines, ['[warn] Sağlık pingi gönderilemedi: HTTP 404']);
});

test('dead-man switch: every ping is bounded in time, so a hung service cannot hang the run', async () => {
  const signals = [];

  await pingHealthcheck('https://hc-ping.com/abc', 'success', silentLogger, async (_url, init) => {
    signals.push(init.signal);
    return reply(200);
  });

  assert.ok(signals[0] instanceof AbortSignal);
});

test('hand-over: the outcome is appended to GITHUB_OUTPUT without disturbing earlier outputs', async () => {
  await withTempDir(async (dir) => {
    const output = join(dir, 'github-output');
    await writeFile(output, 'other=1\n', 'utf8');

    assert.equal(await handOverPing('fail', { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: output }), true);

    assert.equal(await readFile(output, 'utf8'), 'other=1\nping=fail\n');
  });
});

test('hand-over: only ZARA_DEFER_PING="true" with a GITHUB_OUTPUT defers; otherwise the caller pings itself', async () => {
  await withTempDir(async (dir) => {
    const output = join(dir, 'github-output');
    const notDeferred = [
      { ZARA_DEFER_PING: 'TRUE', GITHUB_OUTPUT: output },
      { ZARA_DEFER_PING: '1', GITHUB_OUTPUT: output },
      { ZARA_DEFER_PING: 'true' },
      { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: '' },
    ];

    for (const env of notDeferred) assert.equal(await handOverPing('success', env), false, JSON.stringify(env));

    assert.equal(await exists(output), false);
  });
});

test('hand-over: an outcome that could smuggle in a second output line is refused and nothing is written', async () => {
  await withTempDir(async (dir) => {
    const output = join(dir, 'github-output');

    await assert.rejects(handOverPing('success\nping=fail', { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: output }), /Bilinmeyen sağlık sonucu/);

    assert.equal(await exists(output), false);
  });
});

test('hand-over: a GITHUB_OUTPUT that cannot be written fails loudly instead of pretending', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(handOverPing('success', { ZARA_DEFER_PING: 'true', GITHUB_OUTPUT: dir }));
  });
});

// ---------------------------------------------------------------------------------------------------
// State file

test('state: a file that is not a usable JSON object is set aside intact and the watcher starts afresh', async () => {
  const unusable = {
    empty: '',
    whitespace: ' \r\n\t ',
    truncated: '{"watches":{"hedef":{"listed":tr',
    'a list': '[{"watches":{}}]',
    'a number': '42',
    'a string': '"durum"',
    'a boolean': 'true',
    'binary garbage': '\u0000\u0001ÿ',
  };
  for (const [name, content] of Object.entries(unusable)) {
    await withTempDir(async (dir) => {
      const path = join(dir, 'state.json');
      await writeFile(path, content, 'utf8');

      const { state, warning } = await loadState(path);

      const backups = (await readdir(dir)).filter((file) => file.startsWith('state.json.bozuk-'));
      assert.deepEqual(state, { watches: {}, health: {} }, name);
      assert.equal(backups.length, 1, `${name}: set aside`);
      assert.equal(await readFile(join(dir, backups[0]), 'utf8'), content, `${name}: kept byte for byte`);
      assert.ok(warning.includes(backups[0]), `${name}: the warning names the backup`);
      assert.equal(await exists(path), false, `${name}: no longer in the way`);
    });
  }
});

test('state: a state file saved with a UTF-8 byte order mark still loads', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    await writeFile(path, '﻿{"watches":{"hedef":{"listed":true}},"health":{"lastHeartbeatAt":1}}', 'utf8');

    const { state, warning } = await loadState(path);

    assert.equal(warning, null);
    assert.deepEqual(state, { watches: { hedef: { listed: true } }, health: { lastHeartbeatAt: 1 } });
  });
});

test('state: unknown top-level fields are dropped, unknown fields inside a watch or health are kept', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    const saved = { version: 9, notes: 'x', watches: { hedef: { listed: true, futureField: { a: 1 } } }, health: { consecutiveFailures: 2, newCounter: 5 } };
    await writeFile(path, JSON.stringify(saved), 'utf8');

    const { state, warning } = await loadState(path);

    assert.equal(warning, null);
    assert.deepEqual(state, { watches: saved.watches, health: saved.health });
  });
});

test('state: a very large state (5,000 watches) is saved and loaded back unchanged', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    const watches = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, index) => [
        `izleme-${index}`,
        { listed: index % 2 === 0, offers: { [`${index}:700`]: { price: 590 + index, hit: true, hitSizes: ['XL'], notifyCount: 1 } } },
      ]),
    );
    const big = { watches, health: { consecutiveFailures: 0, lastRunAt: 1_765_000_000_000 } };

    await saveState(path, big);

    assert.deepEqual(await loadState(path), { state: big, warning: null });
  });
});

test('state: saving creates missing folders and leaves no temporary file behind', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'a', 'b', 'c', 'state.json');

    await saveState(path, { watches: { hedef: { listed: false, ad: 'SUNİ KÜRK ığüş 🧥' } }, health: {} });

    assert.deepEqual(await readdir(dirname(path)), ['state.json']);
    assert.equal((await loadState(path)).state.watches.hedef.ad, 'SUNİ KÜRK ığüş 🧥');
  });
});

test('state: a save that cannot replace the file is reported as an error, never swallowed', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    await mkdir(join(path, 'occupied'), { recursive: true }); // a folder sits where the file must go

    await assert.rejects(saveState(path, { watches: {}, health: {} }), /Durum dosyası kaydedilemedi/);
  });
});

test('state: a save whose folder is blocked by a file is reported as an error', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'data'), 'a file, not a folder', 'utf8');

    await assert.rejects(saveState(join(dir, 'data', 'state.json'), { watches: {}, health: {} }));
  });
});

test('state: a state path that cannot be read is an error, not a silent fresh start', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'state.json');
    await mkdir(path);

    await assert.rejects(loadState(path), /Durum dosyası okunamadı/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Config

const VALID = Object.freeze({
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  watches: [{ id: 'a', type: 'search', label: 'Arama', queries: ['kaban'], targetPrice: 800 }],
});
const PRODUCT_WATCH = Object.freeze({ id: 'p', type: 'product', label: 'Kaban', seoId: '06318023', ref: '6318/023', slug: 'kaban', targetPrice: 800 });
const withPatch = (patch) => ({ ...VALID, ...patch });
const withWatch = (patch, base = VALID.watches[0]) => ({ ...VALID, watches: [{ ...base, ...patch }] });

test('config: every invalid field is rejected with a message naming it', () => {
  const invalid = [
    ['a root that is not an object', null, /kök bir nesne/],
    ['a root that is text', 'config', /kök bir nesne/],
    ['no store', withPatch({ store: undefined }), /store\.id/],
    ['a store id given as text', withPatch({ store: { ...VALID.store, id: '11766' } }), /store\.id pozitif/],
    ['an empty store country', withPatch({ store: { ...VALID.store, country: '' } }), /store\.country/],
    ['a blank store language', withPatch({ store: { ...VALID.store, language: '   ' } }), /store\.language/],
    ['watches that are not a list', withPatch({ watches: { a: 1 } }), /watches en az bir kayıt/],
    ['a watch that is null', withPatch({ watches: [null] }), /watches\[0\] bir nesne/],
    ['an unknown watch type', withWatch({ type: 'category' }), /watches\[0\]\.type/],
    ['an empty watch id', withWatch({ id: '' }), /watches\[0\]\.id/],
    ['a blank label', withWatch({ label: ' \t ' }), /watches\[0\]\.label/],
    ['a target price given as text', withWatch({ targetPrice: '800' }), /targetPrice pozitif/],
    ['a negative target price', withWatch({ targetPrice: -800 }), /targetPrice/],
    ['an infinite target price', withWatch({ targetPrice: Infinity }), /targetPrice/],
    ['a missing target price', withWatch({ targetPrice: undefined }), /targetPrice/],
    ['sizes given as one text', withWatch({ sizes: 'XL' }), /sizes metin listesi/],
    ['a number among the excluded names', withWatch({ nameExcludes: ['yakalı', 3] }), /nameExcludes/],
    ['queries given as one text', withWatch({ queries: 'kaban' }), /queries metin listesi/],
    ['a product without ref', withWatch({ ref: undefined }, PRODUCT_WATCH), /watches\[0\]\.ref/],
    ['a product with an empty slug', withWatch({ slug: '' }, PRODUCT_WATCH), /watches\[0\]\.slug/],
    ['a product seoId that lost its leading zero', withWatch({ seoId: 6318023 }, PRODUCT_WATCH), /seoId 8 haneli/],
    ['a broken second watch', withPatch({ watches: [VALID.watches[0], { ...VALID.watches[0], id: 'b', label: '' }] }), /watches\[1\]\.label/],
    ['a fast poll below 10 s', withPatch({ hotPollSeconds: 9 }), /hotPollSeconds en az 10/],
    ['a fast poll above 300 s', withPatch({ hotPollSeconds: 301 }), /hotPollSeconds en fazla 300/],
    ['a poll interval given as text', withPatch({ pollSeconds: '60' }), /pollSeconds pozitif/],
    ['a gap alert below 5 minutes', withPatch({ gapAlertMinutes: 4 }), /gapAlertMinutes en az 5/],
    ['a fractional reminder interval', withPatch({ remindMinutes: 1.5 }), /remindMinutes/],
    ['a Telegram chat id that is not a number', withPatch({ notify: { telegram: { enabled: true, token: TOKEN, chatId: 'benim-sohbetim' } } }), /chatId sayı/],
    ['a Telegram token with a space in it', withPatch({ notify: { telegram: { enabled: true, token: TOKEN.replace(':', ': '), chatId: '42' } } }), /BotFather/],
    ['an empty Pushover token', withPatch({ notify: { pushover: { enabled: true, token: '', user: 'u' } } }), /notify\.pushover\.token/],
    ['an empty ntfy topic', withPatch({ notify: { ntfy: { enabled: true, server: 'https://ntfy.sh', topic: '' } } }), /notify\.ntfy\.topic/],
    ['a healthcheck address given as a number', withPatch({ healthcheckUrl: 42 }), /healthcheckUrl/],
  ];
  for (const [name, raw, field] of invalid) {
    assert.throws(() => validateConfig(raw), (error) => error.message.startsWith('config.json hatalı') && field.test(error.message), name);
  }
});

test('config: an address that is not a URL at all is rejected with a message naming the field', () => {
  assert.throws(() => validateConfig(withPatch({ healthcheckUrl: 'hc-ping.com/abc' })), /healthcheckUrl/);
  assert.throws(() => validateConfig(withPatch({ notify: { ntfy: { enabled: true, server: 'ntfy.sh', topic: 't' } } })), /notify\.ntfy\.server/);
});

test('config: boundary values are accepted and unknown keys are ignored', () => {
  const config = validateConfig({
    ...VALID,
    comment: 'ileride kullanılacak',
    pollSeconds: 10,
    hotPollSeconds: 300,
    gapAlertMinutes: 5,
    maxReminders: 0,
    remindMinutes: 1,
    failureThreshold: 1,
    watches: [{ ...VALID.watches[0], unknownWatchKey: true }],
    notify: { telegram: { enabled: true, token: TOKEN, chatId: -1001234567890 }, color: 'mavi' },
    healthcheckUrl: 'https://hc-ping.com/abc',
  });

  assert.deepEqual(
    [config.pollSeconds, config.hotPollSeconds, config.gapAlertMinutes, config.maxReminders, config.remindMinutes, config.failureThreshold],
    [10, 300, 5, 0, 1, 1],
  );
  assert.equal(config.notify.telegram.chatId, -1001234567890, 'a group chat id is negative');
  assert.equal(config.healthcheckUrl, 'https://hc-ping.com/abc');
  assert.equal('comment' in config, false);
});

test('config: the healthcheck address comes from the environment, then config.local.json, then config.json; blanks fall through', () => {
  const raw = withPatch({ healthcheckUrl: 'https://hc-ping.com/file' });
  const local = { healthcheckUrl: 'https://hc-ping.com/local' };

  assert.equal(validateConfig(mergeSecrets(raw, local, { ZARA_HEALTHCHECK_URL: ' https://hc-ping.com/env\r\n' })).healthcheckUrl, 'https://hc-ping.com/env');
  assert.equal(validateConfig(mergeSecrets(raw, local, { ZARA_HEALTHCHECK_URL: '  ' })).healthcheckUrl, 'https://hc-ping.com/local');
  assert.equal(validateConfig(mergeSecrets(raw, null, {})).healthcheckUrl, 'https://hc-ping.com/file');
});

test('config: only the chat id, or a token made of whitespace, is refused as half a Telegram setup', () => {
  assert.throws(() => mergeSecrets(VALID, null, { ZARA_TELEGRAM_CHAT_ID: '42' }), /birlikte/);
  assert.throws(() => mergeSecrets(VALID, null, { ZARA_TELEGRAM_TOKEN: '\r\n\t', ZARA_TELEGRAM_CHAT_ID: '42' }), /birlikte/);
});

test('config: secrets pasted with a Windows line ending or a tab are trimmed', () => {
  const config = validateConfig(mergeSecrets(VALID, null, { ZARA_TELEGRAM_TOKEN: `\t${TOKEN}\r\n`, ZARA_TELEGRAM_CHAT_ID: '\t42\r\n' }));

  assert.equal(config.notify.telegram.token, TOKEN);
  assert.equal(config.notify.telegram.chatId, '42');
});

test('config: an invalid Telegram token is never echoed back in the error, wherever it came from', () => {
  const bad = '123456789:SECRET-too-short';
  const sources = [
    [null, { ZARA_TELEGRAM_TOKEN: bad, ZARA_TELEGRAM_CHAT_ID: '42' }],
    [{ notify: { telegram: { enabled: true, token: bad, chatId: '42' } } }, {}],
  ];
  for (const [local, env] of sources) {
    assert.throws(() => validateConfig(mergeSecrets(VALID, local, env)), (error) => /BotFather/.test(error.message) && !error.message.includes('SECRET'));
  }
});

test('config: a missing config.json is reported with its path', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'config.json');

    await assert.rejects(loadConfig(path, { env: {} }), (error) => error.message.startsWith('Ayar dosyası okunamadı') && error.message.includes(path));
  });
});

test('config: a config.json that is not JSON is reported with its path', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'config.json');
    await writeFile(path, '{ "store": ', 'utf8');

    await assert.rejects(loadConfig(path, { env: {} }), (error) => error.message.startsWith('Ayar dosyası geçerli JSON değil') && error.message.includes(path));
  });
});

test('config: a broken config.local.json stops the start instead of silently dropping the phone secrets', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify(VALID), 'utf8');
    await writeFile(join(dir, 'config.local.json'), '{ "notify": { "telegram": ', 'utf8');

    await assert.rejects(loadConfig(path, { env: {} }), /config\.local\.json/);
  });
});

test('config: without config.local.json, config.json and the environment are enough', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify(VALID), 'utf8');

    const config = await loadConfig(path, { env: { ZARA_TELEGRAM_TOKEN: TOKEN, ZARA_TELEGRAM_CHAT_ID: '42', ZARA_HEALTHCHECK_URL: 'https://hc-ping.com/env' } });

    assert.equal(config.notify.telegram.enabled, true);
    assert.equal(config.healthcheckUrl, 'https://hc-ping.com/env');
  });
});

test('config: a config.json saved with a UTF-8 byte order mark still loads', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'config.json');
    await writeFile(path, `﻿${JSON.stringify(VALID, null, 2)}`, 'utf8');

    const config = await loadConfig(path, { env: {} });

    assert.equal(config.watches[0].id, 'a');
  });
});

// ---------------------------------------------------------------------------------------------------
// Logger

const AT = () => new Date('2026-12-16T10:00:00.000Z');
const LOGGER_OUTPUT = /^\d{4}-\d{2}-\d{2}T|^Günlük dosyasına/;

/** Collects what the logger writes to the screen; anything else (the test runner's own output) passes through. */
async function captureLogOutput(run) {
  const captured = { stdout: [], stderr: [] };
  const originals = { stdout: process.stdout.write, stderr: process.stderr.write };
  for (const stream of ['stdout', 'stderr']) {
    process[stream].write = function write(chunk, ...rest) {
      if (typeof chunk === 'string' && LOGGER_OUTPUT.test(chunk)) {
        captured[stream].push(chunk);
        return true;
      }
      return originals[stream].call(this, chunk, ...rest);
    };
  }
  try {
    await run();
  } finally {
    process.stdout.write = originals.stdout;
    process.stderr.write = originals.stderr;
  }
  return captured;
}

test('logger: every message becomes one line with a timestamp and a level, on screen and in the file', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'logs', 'nested', 'zara-takip.log');
    const logger = createLogger({ filePath, now: AT });

    const output = await captureLogOutput(async () => {
      await logger.info('ürün adı\n::error::sahte');
      await logger.warn('ikinci');
      await logger.error('üçüncü\r\nsatır');
    });

    const expected = [
      '2026-12-16T10:00:00.000Z [BİLGİ] ürün adı | ::error::sahte\n',
      '2026-12-16T10:00:00.000Z [UYARI] ikinci\n',
      '2026-12-16T10:00:00.000Z [HATA] üçüncü | satır\n',
    ];
    assert.deepEqual(output.stdout, expected);
    assert.equal(await readFile(filePath, 'utf8'), expected.join(''));
  });
});

test('logger: a lone carriage return cannot start a second line either', () => {
  assert.equal(toLogLine('ad\r::error::sahte').includes('\r'), false);
});

test('logger: a log file over 1 MB is cut to its newer half and keeps the newest line', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'zara-takip.log');
    const old = Array.from({ length: 20_000 }, (_, index) => `eski satır ${String(index).padStart(5, '0')} ${'x'.repeat(40)}\n`).join('');
    await writeFile(filePath, old, 'utf8');
    const logger = createLogger({ filePath, now: AT });

    await captureLogOutput(() => logger.info('en yeni satır'));

    const kept = await readFile(filePath, 'utf8');
    assert.ok(Buffer.byteLength(kept) < 1_000_000);
    assert.ok(kept.endsWith('[BİLGİ] en yeni satır\n'));
    assert.match(kept.split('\n')[0], /^eski satır \d{5} x{40}$/, 'the cut falls between two lines');
    assert.equal(kept.includes('eski satır 00000'), false, 'the oldest lines go first');
  });
});

test('logger: a log file that cannot be written never stops the check; the line still reaches the screen', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'logs'), 'a file, not a folder', 'utf8');
    const logger = createLogger({ filePath: join(dir, 'logs', 'zara-takip.log') });

    const output = await captureLogOutput(() => assert.doesNotReject(logger.error('kontrol sürüyor')));

    assert.equal(output.stdout.length, 1);
    assert.match(output.stdout[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[HATA\] kontrol sürüyor\n$/);
    assert.match(output.stderr.join(''), /^Günlük dosyasına yazılamadı: /);
  });
});

// ---------------------------------------------------------------------------------------------------
// Lock

/** The PID of a process that has already exited. */
function exitedPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('error', reject);
    child.on('exit', () => resolve(child.pid));
  });
}

const writeLockFile = (path, content) => writeFile(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');

test('lock: a lock left by a process that has exited is taken over (real process check)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await writeLockFile(path, { pid: await exitedPid(), updatedAt: Date.now() });

    const lock = await acquireLock(path, { pid: 4242 });

    assert.deepEqual(lock, { acquired: true, ownerPid: 4242 });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, 4242);
  });
});

test('lock: a fresh lock held by a live process is respected (real process check)', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await writeLockFile(path, { pid: process.pid, updatedAt: Date.now() });

    assert.deepEqual(await acquireLock(path, { pid: 4242 }), { acquired: false, ownerPid: process.pid });
  });
});

test('lock: a lock owned by a process this user may not signal still counts as held', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    const systemPid = process.platform === 'win32' ? 4 : 1; // always running, never ours
    await writeLockFile(path, { pid: systemPid, updatedAt: Date.now() });

    assert.equal((await acquireLock(path, { pid: 4242 })).acquired, false);
  });
});

test('lock: a corrupt lock file of any shape is treated as absent', async () => {
  const corrupt = ['', 'null', '[]', '{"pid":"777","updatedAt":1}', '{"pid":-1,"updatedAt":1}', '{"pid":1.5,"updatedAt":1}', '{"pid":777}', '{"pid":777,"updatedAt":"dün"}', '{"pid":'];
  for (const content of corrupt) {
    await withTempDir(async (dir) => {
      const path = join(dir, 'daemon.lock');
      await writeLockFile(path, content);

      assert.deepEqual(await acquireLock(path, { pid: 4242, now: 2, isAlive: () => true }), { acquired: true, ownerPid: 4242 }, content);
    });
  }
});

test('lock: a lock path that cannot be read stops the start instead of being ignored', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await mkdir(path); // a folder where the lock file should be

    await assert.rejects(acquireLock(path, { pid: 4242 }));
  });
});

test('lock: the owner restarting under the same PID gets its own lock back', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');
    await acquireLock(path, { pid: 4242, now: 1, isAlive: () => true });

    assert.equal((await acquireLock(path, { pid: 4242, now: 2, isAlive: () => true })).acquired, true);
  });
});

test('lock: refreshing recreates a deleted or corrupt lock for its owner', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'sub', 'daemon.lock');

    assert.equal(await refreshLock(path, { pid: 4242, now: 5 }), true, 'deleted');
    await writeLockFile(path, '{ bozuk');
    assert.equal(await refreshLock(path, { pid: 4242, now: 6 }), true, 'corrupt');

    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { pid: 4242, updatedAt: 6 });
  });
});

test('lock: two watchers starting at the same moment cannot both get the lock', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'daemon.lock');

    const results = await Promise.all([111, 222].map((pid) => acquireLock(path, { pid, now: 1_000, isAlive: () => true })));

    assert.equal(results.filter((result) => result.acquired).length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------
// End to end: the real entry points in a copy of the project, against test/support/fetch-stub-scenarios.mjs

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STUB = pathToFileURL(join(ROOT, 'test', 'support', 'fetch-stub-scenarios.mjs')).href;
const RUN_TIMEOUT_MS = 30_000;
const E2E_CONFIG = Object.freeze({
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  failureThreshold: 3,
  watches: [{ id: 'hedef', type: 'product', label: 'Hedef kaban', seoId: '06318023', ref: '6318/023', slug: 'kisa-suni-kurk-kaban', colorIds: ['700'], targetPrice: 800 }],
  // Never a toast or a browser tab on the machine running the tests.
  notify: { telegram: { enabled: false }, ntfy: { enabled: false }, pushover: { enabled: false }, windowsToast: false, openBrowserOnHit: false },
});
const HEALTHCHECK_URL = 'https://hc-ping.com/1f2e3d4c-0000-4000-8000-000000000000';
const TELEGRAM_SECRETS = Object.freeze({ ZARA_TELEGRAM_TOKEN: TOKEN, ZARA_TELEGRAM_CHAT_ID: '42' });

/** A copy of the project in a temp folder (its real path, so the scripts recognise themselves as the entry point). */
async function withProject(run, { config = E2E_CONFIG, files = {} } = {}) {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'zara-scn-')));
  try {
    await cp(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'package.json'), '{ "type": "module" }\n', 'utf8');
    await writeFile(join(dir, 'config.json'), JSON.stringify(config), 'utf8');
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), content, 'utf8');
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let runCount = 0;

/** Runs one script of the copy; returns its exit code, output and every request it made. */
function runScript(dir, script, { args = [], env = {}, plan = {} } = {}) {
  runCount += 1;
  const log = join(dir, `requests-${runCount}.log`);
  const childEnv = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, SCN_PLAN: JSON.stringify(plan), SCN_LOG: log, ...env };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', STUB, join(dir, 'src', script), ...args], { cwd: dir, env: childEnv, timeout: RUN_TIMEOUT_MS }, async (error, stdout, stderr) => {
      const requests = (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      resolve({ code: error ? error.code : 0, stdout, stderr, requests });
    });
  });
}

/** Runs src/run.js; by default like the workflow does (GitHub Actions, deferred ping, Telegram secrets). */
async function watcher(dir, { github = true, env = {}, ...options } = {}) {
  const output = join(dir, `github-output-${runCount + 1}`);
  const githubEnv = github ? { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: output, ZARA_DEFER_PING: 'true', ...TELEGRAM_SECRETS } : {};
  const run = await runScript(dir, 'run.js', { ...options, env: { ...githubEnv, ...env } });
  return { ...run, handedOver: await readFile(output, 'utf8').catch(() => '') };
}

const calls = (run, service, method = null) => run.requests.filter((request) => request.service === service && (method === null || request.method === method));
const telegramTexts = (run) => calls(run, 'telegram').map((request) => request.body?.text ?? request.body?.caption ?? '');

test('run: a corrupt state file is set aside, and the check still runs and proves life', async () => {
  await withProject(
    async (dir) => {
      const run = await watcher(dir);

      assert.equal(run.code, 0);
      assert.equal(run.handedOver, 'ping=success\n');
      assert.match(run.stdout, /Durum dosyası bozuktu/);
      assert.ok(telegramTexts(run).some((text) => /Kayıt sıfırdan başladı/.test(text)), 'the phone hears that the memory was reset');
      assert.ok((await readdir(join(dir, 'data'))).some((name) => name.startsWith('state.json.bozuk-')));
    },
    { files: { 'data/state.json': '{"watches": {"hedef": {"listed": tr' } },
  );
});

test('run: a state that cannot be saved turns the run red and reports "fail", after the messages went out', async () => {
  await withProject(async (dir) => {
    await mkdir(join(dir, 'data', 'state.json.tmp'), { recursive: true }); // the save's temp file cannot be written

    const run = await watcher(dir);

    assert.equal(run.code, 1);
    assert.equal(run.handedOver, 'ping=fail\n');
    assert.match(run.stdout, /Durum bellekte tutuluyor/);
    assert.match(run.stdout, /::error::Takip sorunlu/);
    assert.equal(calls(run, 'telegram', 'sendMessage').length, 1, 'a disk problem does not hold the message back');
  });
});

test('run: a state path that cannot be read stops the run loudly and hands nothing over', async () => {
  await withProject(async (dir) => {
    await mkdir(join(dir, 'data', 'state.json'), { recursive: true });

    const run = await watcher(dir);

    assert.equal(run.code, 1);
    assert.equal(run.handedOver, '');
    assert.match(run.stderr, /Durum dosyası okunamadı/);
  });
});

test('run: an alert Telegram refuses in two runs in a row becomes "fail"; once it gets through all is well again', async () => {
  await withProject(async (dir) => {
    const first = await watcher(dir, { plan: { zara: 'hit', telegram: 'blocked' } });
    const second = await watcher(dir, { plan: { zara: 'hit', telegram: 'blocked' } });
    const healed = await watcher(dir, { plan: { zara: 'hit' } });

    assert.deepEqual([first.code, second.code, healed.code], [0, 1, 0]);
    assert.deepEqual([first.handedOver, second.handedOver, healed.handedOver], ['ping=success\n', 'ping=fail\n', 'ping=success\n']);
    assert.match(first.stdout, /::error::Telegram'a ulaşmadı \(sonraki kontrolde tekrar denenecek\): HEDEF FİYAT/);
    assert.ok(calls(healed, 'telegram', 'sendPhoto').some((request) => /HEDEF FİYAT! 590 TL/.test(request.body.caption)), 'the lost alert finally arrives');
    for (const run of [first, second, healed]) assertNoSecret(run.stdout + run.stderr, 'on screen');
    assertNoSecret(await readFile(join(dir, 'logs', 'zara-takip.log'), 'utf8'), 'in the log file');
  });
});

test('run: a target-price alert reaches Telegram once, as a photo with caption, sound and button', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { plan: { zara: 'hit' } });

    const hits = calls(run, 'telegram', 'sendPhoto').filter((request) => /HEDEF FİYAT/.test(request.body.caption));
    assert.equal(run.code, 0);
    assert.equal(run.handedOver, 'ping=success\n');
    assert.equal(hits.length, 1);
    assert.match(hits[0].body.caption, /590 TL/);
    assert.equal(hits[0].body.disable_notification, 'false');
    assert.equal(JSON.parse(hits[0].body.reply_markup).inline_keyboard[0][0].url, PRODUCT_URL);
    assert.ok(hits[0].body.photo.bytes > 0);
    assert.equal(telegramTexts(run).filter((text) => /HEDEF FİYAT/.test(text)).length, 1, 'no second copy as text');
  });
});

test("run: when Zara's CDN refuses the photo, the alert still arrives as text with its button", async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { plan: { zara: 'hit', photo: 'forbidden' } });

    const hit = calls(run, 'telegram', 'sendMessage').find((request) => /HEDEF FİYAT/.test(request.body.text));
    assert.equal(run.code, 0);
    assert.equal(calls(run, 'telegram', 'sendPhoto').length, 0);
    assert.ok(hit, 'the alert went as text');
    assert.equal(hit.body.reply_markup.inline_keyboard[0][0].url, PRODUCT_URL);
  });
});

test('run: an outage alert is followed by a "working again" note and proof of life once Zara answers', async () => {
  await withProject(
    async (dir) => {
      const down = await watcher(dir, { plan: { zara: 'blocked' } });
      const back = await watcher(dir);

      assert.deepEqual([down.code, back.code], [0, 0], 'an outage alone never turns the run red');
      assert.deepEqual([down.handedOver, back.handedOver], ['ping=skip\n', 'ping=success\n']);
      assert.ok(telegramTexts(down).some((text) => /ÇALIŞMIYOR/.test(text)));
      assert.ok(telegramTexts(back).some((text) => /yeniden çalışıyor/.test(text)));
    },
    { config: { ...E2E_CONFIG, failureThreshold: 1 } },
  );
});

test('run: a dry run with a hit prints the alert but sends nothing and writes nothing', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { args: ['--dry-run'], plan: { zara: 'hit' } });

    assert.equal(run.code, 0);
    assert.match(run.stdout, /\[TARGET_HIT\] HEDEF FİYAT! 590 TL/);
    assert.deepEqual([calls(run, 'telegram').length, calls(run, 'photo').length, calls(run, 'healthcheck').length], [0, 0, 0]);
    assert.equal(run.handedOver, '');
    assert.equal(await exists(join(dir, 'data')), false);
    assert.equal(await exists(join(dir, 'logs')), false);
  });
});

test('run: --test-notify that cannot reach Telegram exits 1 and names the failed channel', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { args: ['--test-notify'], plan: { telegram: 'blocked' } });

    assert.equal(run.code, 1);
    assert.match(run.stdout, /Test bildirimi BAŞARISIZ \(çalışmayan kanal: telegram\)/);
    assert.equal(run.handedOver, '');
  });
});

test('run: on GitHub without Telegram secrets the run is red and says why', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { env: { ZARA_TELEGRAM_TOKEN: undefined, ZARA_TELEGRAM_CHAT_ID: undefined } });

    assert.equal(run.code, 1);
    assert.match(run.stdout, /::error::Telegram bağlı değil/);
  });
});

test('run: half a Telegram setup in the environment stops the run without printing the token', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { env: { ZARA_TELEGRAM_CHAT_ID: '' } });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /ZARA_TELEGRAM_TOKEN ve ZARA_TELEGRAM_CHAT_ID/);
    assert.equal(run.handedOver, '');
    assert.deepEqual(run.requests, []);
    assertNoSecret(run.stdout + run.stderr);
  });
});

test('run: a malformed Telegram token names its source and is never printed', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { env: { ZARA_TELEGRAM_TOKEN: '987654321:tooShortSECRETvalue' } });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /kaynak: ZARA_TELEGRAM_TOKEN/);
    assert.equal((run.stdout + run.stderr).includes('tooShortSECRETvalue'), false);
  });
});

test('run: a one-off check steps aside for a running daemon: nothing checked, sent, saved or reported', async () => {
  await withProject(
    async (dir) => {
      const run = await watcher(dir);

      assert.equal(run.code, 0);
      assert.match(run.stdout, new RegExp(`İzleyici zaten arka planda çalışıyor \\(PID ${process.pid}\\)`));
      assert.deepEqual(run.requests, []);
      assert.equal(run.handedOver, '');
      assert.equal(await exists(join(dir, 'data', 'state.json')), false);
    },
    { files: { 'data/daemon.lock': JSON.stringify({ pid: process.pid, updatedAt: Date.now() }) } },
  );
});

test('run: a second daemon exits at once while a live one holds the lock', async () => {
  await withProject(
    async (dir) => {
      const run = await runScript(dir, 'run.js', { args: ['--daemon'] });

      assert.equal(run.code, 0);
      assert.match(run.stdout, new RegExp(`Zaten çalışan bir izleyici var \\(PID ${process.pid}\\), bu kopya kapanıyor`));
      assert.deepEqual(run.requests, []);
    },
    { files: { 'data/daemon.lock': JSON.stringify({ pid: process.pid, updatedAt: Date.now() }) } },
  );
});

test('run: off GitHub the watcher pings the switch itself: success after a real check, nothing when Zara was unreachable', async () => {
  await withProject(
    async (dir) => {
      const checked = await watcher(dir, { github: false, env: TELEGRAM_SECRETS });
      const blind = await watcher(dir, { github: false, env: TELEGRAM_SECRETS, plan: { zara: 'blocked' } });

      assert.deepEqual(calls(checked, 'healthcheck').map((request) => request.url), [HEALTHCHECK_URL]);
      assert.deepEqual(calls(blind, 'healthcheck'), []);
      assert.deepEqual([checked.code, blind.code], [0, 0]);
    },
    { config: { ...E2E_CONFIG, healthcheckUrl: HEALTHCHECK_URL } },
  );
});

test('run: a deferred ping without a GITHUB_OUTPUT to hand it to is sent directly instead of being lost', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { github: false, env: { ...TELEGRAM_SECRETS, ZARA_DEFER_PING: 'true', ZARA_HEALTHCHECK_URL: HEALTHCHECK_URL } });

    assert.equal(run.code, 0);
    assert.deepEqual(calls(run, 'healthcheck').map((request) => request.url), [HEALTHCHECK_URL]);
  });
});

test('run: an unreachable dead-man switch only warns; the check itself stays green', async () => {
  await withProject(async (dir) => {
    const run = await watcher(dir, { github: false, env: { ...TELEGRAM_SECRETS, ZARA_HEALTHCHECK_URL: HEALTHCHECK_URL }, plan: { healthcheck: 'unreachable' } });

    assert.equal(run.code, 0);
    assert.equal(calls(run, 'healthcheck').length, 2, 'tried twice');
    assert.match(run.stdout, /Sağlık pingi gönderilemedi: fetch failed/);
    assert.equal(run.stdout.includes('1f2e3d4c'), false, 'the check address stays private');
  });
});

// ---------------------------------------------------------------------------------------------------
// End to end: the one-time Telegram pairing (src/telegram-setup.js)

const PRIVATE_CHAT = Object.freeze({ getUpdates: { status: 200, body: { ok: true, result: [{ update_id: 1, message: { chat: { id: 555, type: 'private' } } }] } } });
const setup = (dir, options) => runScript(dir, 'telegram-setup.js', options);

test('telegram-setup: pairs with the chat that wrote, keeps the other local settings, and never prints the token', async () => {
  const existing = { healthcheckUrl: 'https://hc-ping.com/abc', notify: { ntfy: { enabled: true, server: 'https://ntfy.sh', topic: 't' } } };
  await withProject(
    async (dir) => {
      const run = await setup(dir, { env: { ZARA_TELEGRAM_TOKEN: TOKEN }, plan: { telegram: PRIVATE_CHAT } });

      const saved = JSON.parse(await readFile(join(dir, 'config.local.json'), 'utf8'));
      const welcome = calls(run, 'telegram', 'sendMessage');
      assert.equal(run.code, 0);
      assert.deepEqual(saved, { ...existing, notify: { ...existing.notify, telegram: { enabled: true, token: TOKEN, chatId: '555' } } });
      assert.equal(welcome.length, 1);
      assert.equal(welcome[0].body.chat_id, 555);
      assert.match(welcome[0].body.text, /bağlandı/);
      assert.match(run.stdout, /zara_takip_bot.*555/);
      assertNoSecret(run.stdout + run.stderr);
    },
    { files: { 'config.local.json': JSON.stringify(existing) } },
  );
});

test('telegram-setup: without a valid token it explains the usage and contacts nobody', async () => {
  await withProject(async (dir) => {
    for (const args of [[], ['yanlis-token'], [`${TOKEN} `]]) {
      const run = await setup(dir, { args });

      assert.equal(run.code, 1, JSON.stringify(args));
      assert.match(run.stderr, /Kullanım: node src\/telegram-setup\.js/);
      assert.deepEqual(run.requests, []);
    }
    assert.equal(await exists(join(dir, 'config.local.json')), false);
  });
});

test('telegram-setup: a token Telegram rejects is reported without echoing it, and nothing is saved', async () => {
  await withProject(async (dir) => {
    const run = await setup(dir, { args: [TOKEN], plan: { telegram: { getMe: { status: 401, body: { ok: false, error_code: 401, description: 'Unauthorized' } } } } });

    assert.equal(run.code, 1);
    assert.match(run.stderr, /Telegram getMe başarısız: Unauthorized/);
    assertNoSecret(run.stdout + run.stderr);
    assert.equal(await exists(join(dir, 'config.local.json')), false);
  });
});

test('telegram-setup: until someone writes to the bot in a private chat it asks for /start and saves nothing', async () => {
  const noPrivateChat = [[], [{ update_id: 2, message: { chat: { id: -100, type: 'group' } } }]];
  await withProject(async (dir) => {
    for (const result of noPrivateChat) {
      const run = await setup(dir, { args: [TOKEN], plan: { telegram: { getUpdates: { status: 200, body: { ok: true, result } } } } });

      assert.equal(run.code, 2, JSON.stringify(result));
      assert.match(run.stdout, /\/start/);
      assert.deepEqual(calls(run, 'telegram', 'sendMessage'), []);
    }
    assert.equal(await exists(join(dir, 'config.local.json')), false);
  });
});

test('telegram-setup: a corrupt config.local.json is left untouched rather than overwritten', async () => {
  const corrupt = '{ "healthcheckUrl": "https://hc-ping.com/abc", ';
  await withProject(
    async (dir) => {
      const run = await setup(dir, { args: [TOKEN], plan: { telegram: PRIVATE_CHAT } });

      assert.equal(run.code, 1);
      assert.equal(await readFile(join(dir, 'config.local.json'), 'utf8'), corrupt);
      assert.deepEqual(calls(run, 'telegram', 'sendMessage'), []);
      assertNoSecret(run.stdout + run.stderr);
    },
    { files: { 'config.local.json': corrupt } },
  );
});
