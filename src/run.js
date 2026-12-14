// Entry point.
//   node src/run.js               one check, then exit (used by the GitHub Actions schedule)
//   node src/run.js --daemon      keep checking every pollSeconds (used by the Windows task / systemd)
//   node src/run.js --dry-run     one check, print what would be sent, change nothing
//   node src/run.js --test-notify send a test notification to every configured channel

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { judgeRun, runCheck } from './check.js';
import { loadConfig } from './config.js';
import { PRIORITY } from './evaluate.js';
import { acquireLock, refreshLock } from './lock.js';
import { createLogger } from './logger.js';
import { createNotifier } from './notify.js';
import { loadState, saveState } from './state.js';
import { createZaraClient } from './zara-client.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PATHS = Object.freeze({
  config: join(ROOT, 'config.json'),
  state: join(ROOT, 'data', 'state.json'),
  lock: join(ROOT, 'data', 'daemon.lock'),
  log: join(ROOT, 'logs', 'zara-takip.log'),
});
const JITTER_RATIO = 0.2;
const HEALTHCHECK_TIMEOUT_MS = 10_000;
const FALLBACK_POLL_SECONDS = 60; // used only when config.json cannot be read
const BROKEN_CYCLES_BEFORE_ALERT = 5;
const TEST_URL = 'https://www.zara.com/tr/';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withJitter(seconds) {
  const spread = seconds * JITTER_RATIO;
  return Math.round((seconds - spread + Math.random() * 2 * spread) * 1000);
}

/**
 * Dead-man's switch: an outside service (healthchecks.io) alerts the phone through its own channel
 * when these pings stop, which is the only way to learn that the watcher is not running at all.
 * A '/fail' ping reports at once that alerts cannot reach the phone.
 */
async function pingHealthcheck(url, outcome, logger) {
  if (!url || outcome === 'skip') return;
  const target = new URL(url);
  if (outcome === 'fail') target.pathname = `${target.pathname.replace(/\/$/, '')}/fail`;
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS) });
    if (!response.ok) await logger.warn(`Sağlık pingi HTTP ${response.status} döndü`);
  } catch (error) {
    await logger.warn(`Sağlık pingi gönderilemedi: ${error.message}`);
  }
}

/** GitHub Actions turns these lines into visible annotations on the run page. */
function annotate(level, message) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  process.stdout.write(`::${level}::${message.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}\n`);
}

async function buildDeps(logger, dryRun) {
  const config = await loadConfig(PATHS.config);
  return {
    config,
    logger,
    client: createZaraClient({ store: config.store }),
    notifier: createNotifier({ notify: config.notify, logger }),
    dryRun,
  };
}

/**
 * Runs one check and persists the result.
 * @param {object | null} carriedState state from an earlier cycle whose save failed; it is newer than the file on disk
 * @returns {Promise<{ result: object, unsavedState: object | null, verdict: object }>}
 */
async function checkOnce({ config, client, notifier, logger, dryRun }, carriedState = null) {
  let state = carriedState;
  if (state === null) {
    const loaded = await loadState(PATHS.state);
    if (loaded.warning) await logger.warn(loaded.warning);
    state = loaded.state;
  }
  const result = await runCheck({ config, state, client, notifier, logger, now: Date.now(), dryRun });
  if (dryRun) return { result, unsavedState: null, verdict: judgeRun(result, { saveFailed: false, failureThreshold: config.failureThreshold }) };

  let unsavedState = null;
  try {
    await saveState(PATHS.state, result.nextState);
  } catch (error) {
    // Alerts already went out. Carrying the state in memory stops the next cycle from sending them all again.
    await logger.error(`${error.message}. Durum bellekte tutuluyor.`);
    unsavedState = result.nextState;
  }
  const verdict = judgeRun(result, { saveFailed: unsavedState !== null, failureThreshold: config.failureThreshold });
  await pingHealthcheck(config.healthcheckUrl, verdict.ping, logger);
  return { result, unsavedState, verdict };
}

/** The check cycle itself keeps crashing (bad config.json, disk trouble): tell the phone through the last working setup. */
async function alertBrokenCycles(lastGoodDeps, logger, error) {
  if (!lastGoodDeps) return;
  try {
    await lastGoodDeps.notifier.send({
      type: 'MONITOR_BROKEN',
      priority: PRIORITY.HIGH,
      tags: ['warning'],
      title: 'Zara takip ÇALIŞMIYOR (ayar ya da dosya hatası)',
      message: `Son ${BROKEN_CYCLES_BEFORE_ALERT} kontrol başlatılamadı. Bu sürede indirim kaçabilir.\n${error.message}`,
      url: null,
    });
  } catch (sendError) {
    await logger.error(`Arıza bildirimi gönderilemedi: ${sendError.message}`);
  }
}

async function runDaemon(logger) {
  const lock = await acquireLock(PATHS.lock);
  if (!lock.acquired) {
    await logger.info(`Zaten çalışan bir izleyici var (PID ${lock.ownerPid}), bu kopya kapanıyor.`);
    return;
  }
  await logger.info(`İzleyici başladı (PID ${process.pid}).`);

  let seconds = FALLBACK_POLL_SECONDS;
  let unsavedState = null;
  let lastGoodDeps = null;
  let brokenCycles = 0;
  for (;;) {
    try {
      if (!(await refreshLock(PATHS.lock))) {
        await logger.warn('Kilit başka bir izleyiciye geçmiş, bu kopya kapanıyor.');
        return;
      }
      // Settings are re-read every cycle, so edits to config.json apply without a restart.
      const deps = await buildDeps(logger, false);
      const outcome = await checkOnce(deps, unsavedState);
      unsavedState = outcome.unsavedState;
      seconds = outcome.result.hasListedProduct ? deps.config.hotPollSeconds : deps.config.pollSeconds;
      lastGoodDeps = deps;
      brokenCycles = 0;
    } catch (error) {
      // A failed cycle must never kill the daemon; the next cycle retries.
      brokenCycles += 1;
      await logger.error(`Kontrol döngüsü hata verdi (${brokenCycles}. kez): ${error.stack ?? error.message}`);
      if (brokenCycles % BROKEN_CYCLES_BEFORE_ALERT === 0) await alertBrokenCycles(lastGoodDeps, logger, error);
    }
    await sleep(withJitter(seconds));
  }
}

async function sendTestNotification({ notifier, logger }) {
  const { delivered, failed } = await notifier.send({
    type: 'TEST',
    priority: PRIORITY.MAX,
    tags: ['white_check_mark'],
    title: 'Zara takip: test bildirimi',
    message: 'Bu bildirimi görüyorsan sistem sana ulaşabiliyor. Gerçek alarm da böyle gelecek.',
    url: TEST_URL,
  });
  if (!notifier.hasRemoteChannel) await logger.warn('Telefona bildirim kanalı bağlı değil; yalnızca bu bilgisayarda denendi.');
  const allWorked = delivered && failed.length === 0;
  await logger.info(allWorked ? 'Test bildirimi gönderildi.' : `Test bildirimi BAŞARISIZ (çalışmayan kanal: ${failed.join(', ') || 'hiçbiri ulaşmadı'}).`);
  return allWorked;
}

/** A one-off check must not race a running daemon for the same state file. */
async function runSingleCheck(deps) {
  if (!deps.dryRun) {
    const lock = await acquireLock(PATHS.lock);
    if (!lock.acquired) {
      await deps.logger.info(`İzleyici zaten arka planda çalışıyor (PID ${lock.ownerPid}); ayrıca kontrol yapılmadı. Deneme için --dry-run kullan.`);
      return 0;
    }
  }
  const { result, verdict } = await checkOnce(deps);
  if (deps.dryRun) {
    for (const event of result.events) process.stdout.write(`\n[${event.type}] ${event.title}\n${event.message}\n${event.url ?? ''}\n`);
  }
  for (const event of result.undelivered) annotate('error', `Telegram'a ulaşmadı (sonraki kontrolde tekrar denenecek): ${event.title}`);
  if (verdict.broken) annotate('error', `Takip sorunlu: ${result.errors.join(' | ') || 'bildirim ya da kayıt hatası'}`);
  else if (verdict.degraded) annotate('warning', `Geçici hata, sonraki kontrolde tekrar denenecek: ${result.errors.join(' | ')}`);
  // A red run (and GitHub's e-mail) means the owner must act; a passing hiccup stays green.
  return verdict.broken ? 1 : 0;
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  const dryRun = flags.has('--dry-run');
  const logger = createLogger({ filePath: dryRun ? null : PATHS.log });

  if (flags.has('--daemon')) {
    await runDaemon(logger);
    return;
  }
  const deps = await buildDeps(logger, dryRun);
  process.exitCode = flags.has('--test-notify') ? ((await sendTestNotification(deps)) ? 0 : 1) : await runSingleCheck(deps);
}

main().catch((error) => {
  process.stderr.write(`Zara takip başlatılamadı: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
