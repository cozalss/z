// One full check cycle: fetch every watch, decide, notify, and return the state to persist.

import { collectOffers } from './collect.js';
import { evaluateWatch, matchesWatch } from './evaluate.js';
import { DEGRADED_ALERT_AFTER_RUNS, evaluateHealth } from './health.js';
import { normalizeSeoId } from './parse.js';
import { formatTl } from './text.js';

// Status notes whose loss costs nothing: they are retried next run and say nothing urgent.
const ROUTINE_EVENT_TYPES = new Set(['HEARTBEAT', 'MONITOR_RECOVERED', 'MONITOR_GAP', 'MONITOR_DEGRADED', 'DELISTED']);
// An alert that matters is reported as lost only when it failed in this many runs in a row: one Telegram
// blip is healed by the next run's retry and must not raise the dead-man switch's alarm.
export const LOST_RUNS_BEFORE_ALARM = 2;

/** True for a status note whose loss is harmless (see ROUTINE_EVENT_TYPES). */
export const isRoutineEvent = (event) => ROUTINE_EVENT_TYPES.has(event.type);

const NO_PHONE_CHANNEL_WARNING = 'Telefona bildirim kanalı (Telegram) bağlı değil: alarmlar yalnızca bu bilgisayarda görünür';

function summarize(watch, offers) {
  const matched = offers.filter((offer) => matchesWatch(offer, watch));
  if (matched.length === 0) {
    return watch.type === 'product' ? `${watch.label}: listede yok` : `${watch.label}: eşleşen ürün yok`;
  }
  const cheapest = Math.min(...matched.map((offer) => offer.price));
  return watch.type === 'product'
    ? `${watch.label}: SATIŞTA, ${formatTl(cheapest)} (hedef ${formatTl(watch.targetPrice)})`
    : `${watch.label}: ${matched.length} ürün, en ucuz ${formatTl(cheapest)} (hedef ${formatTl(watch.targetPrice)})`;
}

/** @returns {Promise<object[]>} the events that did not reach the shopper */
async function deliver(events, notifier, { dryRun, remoteOnly = false }) {
  const undelivered = [];
  for (const event of events) {
    const delivered = dryRun ? true : (await notifier.send(event, { remoteOnly })).delivered;
    if (!delivered) undelivered.push(event);
  }
  return undelivered;
}

async function checkWatch({ watch, previous, config, client, notifier, logger, now, dryRun, coveredSeoIds = new Set() }) {
  let collected;
  try {
    const found = await collectOffers(watch, client, config.store);
    // A coat that a product watch already checked in this run is judged there (all its colours, the
    // strict listing rules); judging it here too would ring every alarm twice.
    collected = { ...found, offers: found.offers.filter((offer) => !coveredSeoIds.has(normalizeSeoId(offer.seoId))) };
  } catch (error) {
    const failure = `${watch.label}: ${error.message}`;
    return { watch, state: previous, events: [], errors: [failure], failure, warnings: [], summary: `${watch.label}: KONTROL EDİLEMEDİ` };
  }

  const { events, next } = evaluateWatch({
    watch,
    offers: collected.offers,
    previous,
    now,
    remindMinutes: config.remindMinutes,
    maxReminders: config.maxReminders,
    complete: collected.warnings.length === 0,
  });
  for (const event of events) await logger.info(`OLAY ${event.type}: ${event.title}`);

  // A retry of a lost push must not pop the toast and open the browser tab all over again.
  const undelivered = await deliver(events, notifier, { dryRun, remoteOnly: previous?.retryRemoteOnly === true });
  const warnings = collected.warnings.map((warning) => `${watch.label}: ${warning}`);

  return {
    watch,
    state: rollBackLost(next, previous, undelivered),
    events,
    undelivered,
    errors: warnings,
    failure: null,
    warnings,
    summary: summarize(watch, collected.offers),
    hasListedProduct: watch.type === 'product' && next.listed,
  };
}

/**
 * Puts back only the parts of the state whose alert did not reach the phone, so the next cycle raises
 * exactly those alerts again, and alerts that did arrive are not repeated.
 */
function rollBackLost(next, savedState, undelivered) {
  if (undelivered.length === 0) return next;
  const previous = savedState ?? {};
  const offers = { ...next.offers };
  let { listed } = next;
  for (const event of undelivered) {
    const before = previous.offers?.[event.offerKey];
    if (event.type === 'PRICE_DROP' && before !== undefined && offers[event.offerKey] !== undefined) {
      // Only the price comparison is rolled back, so the note comes again. The buy-now state of this
      // run stays as it is: had the coat sold out in this run, its restock must still ring.
      offers[event.offerKey] = { ...offers[event.offerKey], price: before.price, lowestPrice: before.lowestPrice, lowestAt: before.lowestAt };
    } else if (event.offerKey !== undefined) {
      // The offer was seen in this run (it raised the event), so the restored record must not keep an
      // old "missing since": that would soon count it as gone and restart its alarm episode.
      const { missingSince, ...seenNow } = before ?? {};
      if (before === undefined) delete offers[event.offerKey];
      else offers[event.offerKey] = seenNow;
    }
    if (event.type === 'LISTED' || event.type === 'DELISTED') listed = previous.listed;
  }
  return { ...next, listed, offers, retryRemoteOnly: true };
}

/** A health alert that could not be delivered must fire again next cycle, not wait for the next repeat. */
function healthStateAfterDelivery(health, undelivered, previousHealth, failureThreshold) {
  const lost = new Set(undelivered.map((event) => event.type));
  return {
    ...health.next,
    ...(lost.has('HEARTBEAT') ? { lastHeartbeatAt: previousHealth.lastHeartbeatAt ?? null } : {}),
    // A lost "not working" alert is retried; but if an earlier one reached the phone and no recovery
    // followed, the owner still believes it is down, and the recovery note must still come.
    ...(lost.has('MONITOR_DOWN') ? { alerted: previousHealth.alerted === true, consecutiveFailures: failureThreshold - 1 } : {}),
    ...(lost.has('MONITOR_RECOVERED') ? { alerted: true } : {}),
    ...(lost.has('MONITOR_GAP') ? { lastRunAt: previousHealth.lastRunAt } : {}),
    ...(lost.has('MONITOR_DEGRADED') ? { consecutiveDegraded: DEGRADED_ALERT_AFTER_RUNS - 1 } : {}),
  };
}

/**
 * @returns {Promise<{ nextState: object, events: object[], errors: string[], undelivered: object[], uncheckedWatches: number, hasListedProduct: boolean }>}
 *   errors: every problem of this run, for the log; uncheckedWatches: watches that could not be checked at all
 */
export async function runCheck({ config, state, client, notifier, logger, now, dryRun = false }) {
  const savedWatches = state?.watches ?? {};
  const savedHealth = state?.health ?? {};
  const check = (watch, coveredSeoIds) =>
    checkWatch({ watch, previous: savedWatches[watch.id], config, client, notifier, logger, now, dryRun, coveredSeoIds });
  // Product watches go first: a coat they could check is then left out of the searches. Should a
  // product watch be blind in this run, the searches still judge its coat, so nothing is lost.
  const productResults = await Promise.all(config.watches.filter((watch) => watch.type === 'product').map((watch) => check(watch)));
  const coveredSeoIds = new Set(productResults.filter((result) => result.failure === null).map((result) => normalizeSeoId(result.watch.seoId)));
  const searchResults = await Promise.all(config.watches.filter((watch) => watch.type !== 'product').map((watch) => check(watch, coveredSeoIds)));
  const byId = new Map([...productResults, ...searchResults].map((result) => [result.watch.id, result]));
  const results = config.watches.map((watch) => byId.get(watch.id));

  const errors = results.flatMap((result) => result.errors);
  for (const message of errors) await logger.warn(message);
  if (!notifier.hasRemoteChannel) await logger.warn(NO_PHONE_CHANNEL_WARNING);
  const failures = results.map((result) => result.failure).filter((failure) => failure !== null);

  const health = evaluateHealth({
    previous: savedHealth,
    errors: failures,
    warnings: results.flatMap((result) => result.warnings),
    now,
    failureThreshold: config.failureThreshold,
    heartbeatHours: config.heartbeatHours,
    gapAlertMinutes: config.gapAlertMinutes,
    summaryLines: results.map((result) => result.summary),
  });
  const undeliveredHealth = await deliver(health.events, notifier, { dryRun });
  const undelivered = [...results.flatMap((result) => result.undelivered ?? []), ...undeliveredHealth];
  for (const event of undelivered) await logger.error(`Bildirim telefona ulaşmadı, sonraki kontrolde tekrar denenecek: ${event.title}`);

  const events = [...results.flatMap((result) => result.events), ...health.events];
  const lostCritical = undelivered.some((event) => !isRoutineEvent(event));
  const deliveredCritical = events.some((event) => !isRoutineEvent(event) && !undelivered.includes(event));
  const nextState = {
    watches: Object.fromEntries(results.filter((result) => result.state !== undefined).map((result) => [result.watch.id, result.state])),
    health: {
      ...healthStateAfterDelivery(health, undeliveredHealth, savedHealth, config.failureThreshold),
      // Runs in a row in which an alert that matters could not reach the phone (it is retried every run).
      // It is cleared by an alert that matters getting through, or by a complete run with nothing lost.
      // A run that could not check a watch, and so did not even try its pending alert, proves nothing
      // about delivery: it neither adds nor clears.
      consecutiveLostRuns: lostCritical
        ? (savedHealth.consecutiveLostRuns ?? 0) + 1
        : deliveredCritical || failures.length === 0
          ? 0
          : savedHealth.consecutiveLostRuns ?? 0,
    },
  };

  await logger.info(`Kontrol bitti: ${results.map((result) => result.summary).join(' | ')}`);
  return {
    nextState,
    events,
    errors,
    undelivered,
    uncheckedWatches: failures.length,
    hasListedProduct: results.some((result) => result.hasListedProduct === true),
  };
}

/**
 * Sorts a finished run into what the owner must hear about, and what the dead-man switch is told.
 * - broken: an alert that matters did not reach the phone in LOST_RUNS_BEFORE_ALARM runs in a row (a
 *   single loss is retried next run), or the state could not be kept. The run turns red (GitHub
 *   e-mails the owner) and the switch gets "fail", because nothing else would tell anyone.
 * - down: Zara has failed long enough for the Telegram "not working" alert. The run stays green (no
 *   e-mail on every run of an outage); the switch hears nothing and raises its own alarm.
 * - The switch hears "success" only when every watch was really checked: a run that could not look at
 *   Zara must never count as proof of life.
 */
export function judgeRun(result, { saveFailed, failureThreshold }) {
  const down = (result.nextState.health.consecutiveFailures ?? 0) >= failureThreshold;
  const lostAlerts = (result.nextState.health.consecutiveLostRuns ?? 0) >= LOST_RUNS_BEFORE_ALARM;
  const broken = lostAlerts || saveFailed;
  const blind = (result.uncheckedWatches ?? 0) > 0;
  return {
    broken,
    down,
    degraded: !broken && result.errors.length > 0,
    ping: broken ? 'fail' : blind ? 'skip' : 'success',
  };
}
