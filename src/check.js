// One full check cycle: fetch every watch, decide, notify, and return the state to persist.

import { collectOffers } from './collect.js';
import { evaluateWatch, matchesWatch } from './evaluate.js';
import { evaluateHealth } from './health.js';
import { formatTl } from './text.js';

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

async function checkWatch({ watch, previous, config, client, notifier, logger, now, dryRun }) {
  let collected;
  try {
    collected = await collectOffers(watch, client, config.store);
  } catch (error) {
    return { watch, state: previous, events: [], errors: [`${watch.label}: ${error.message}`], summary: `${watch.label}: KONTROL EDİLEMEDİ` };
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
  const errors = collected.warnings.map((warning) => `${watch.label}: ${warning}`);

  return {
    watch,
    state: rollBackLost(next, previous, undelivered),
    events,
    undelivered,
    errors,
    summary: summarize(watch, collected.offers),
    hasListedProduct: watch.type === 'product' && next.listed,
  };
}

/**
 * Puts back only the parts of the state whose alert did not reach the phone, so the next cycle raises
 * exactly those alerts again, and alerts that did arrive are not repeated.
 */
function rollBackLost(next, previous = {}, undelivered) {
  if (undelivered.length === 0) return next;
  const offers = { ...next.offers };
  let { listed } = next;
  for (const event of undelivered) {
    if (event.offerKey !== undefined) {
      if (previous.offers?.[event.offerKey] === undefined) delete offers[event.offerKey];
      else offers[event.offerKey] = previous.offers[event.offerKey];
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
    ...(lost.has('MONITOR_DOWN') ? { alerted: false, consecutiveFailures: failureThreshold - 1 } : {}),
    ...(lost.has('MONITOR_RECOVERED') ? { alerted: true } : {}),
    ...(lost.has('MONITOR_GAP') ? { lastRunAt: previousHealth.lastRunAt } : {}),
  };
}

/**
 * @returns {Promise<{ nextState: object, events: object[], errors: string[], undelivered: object[], hasListedProduct: boolean }>}
 */
export async function runCheck({ config, state, client, notifier, logger, now, dryRun = false }) {
  const results = await Promise.all(
    config.watches.map((watch) =>
      checkWatch({ watch, previous: state.watches[watch.id], config, client, notifier, logger, now, dryRun }),
    ),
  );

  const errors = results.flatMap((result) => result.errors);
  for (const message of errors) await logger.warn(message);
  if (!notifier.hasRemoteChannel) await logger.warn(NO_PHONE_CHANNEL_WARNING);

  const health = evaluateHealth({
    previous: state.health,
    errors,
    now,
    failureThreshold: config.failureThreshold,
    heartbeatHours: config.heartbeatHours,
    gapAlertMinutes: config.gapAlertMinutes,
    summaryLines: results.map((result) => result.summary),
  });
  const undeliveredHealth = await deliver(health.events, notifier, { dryRun });
  const undelivered = [...results.flatMap((result) => result.undelivered ?? []), ...undeliveredHealth];
  for (const event of undelivered) await logger.error(`Bildirim telefona ulaşmadı, sonraki kontrolde tekrar denenecek: ${event.title}`);

  const nextState = {
    watches: Object.fromEntries(results.filter((result) => result.state !== undefined).map((result) => [result.watch.id, result.state])),
    health: healthStateAfterDelivery(health, undeliveredHealth, state.health, config.failureThreshold),
  };

  await logger.info(`Kontrol bitti: ${results.map((result) => result.summary).join(' | ')}`);
  return {
    nextState,
    events: [...results.flatMap((result) => result.events), ...health.events],
    errors,
    undelivered,
    hasListedProduct: results.some((result) => result.hasListedProduct === true),
  };
}

/**
 * Sorts a finished run into what the owner must hear about.
 * - broken: alerts did not reach the phone, or the state could not be kept, or Zara has failed long enough to alert
 * - degraded: some request failed, the next run retries (no alarm, no red run)
 */
export function judgeRun(result, { saveFailed, failureThreshold }) {
  const down = (result.nextState.health.consecutiveFailures ?? 0) >= failureThreshold;
  const lostAlerts = result.undelivered.length > 0;
  const broken = lostAlerts || saveFailed || down;
  return {
    broken,
    degraded: !broken && result.errors.length > 0,
    ping: lostAlerts || saveFailed ? 'fail' : down ? 'skip' : 'success',
  };
}
