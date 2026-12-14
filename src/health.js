// Watches the watcher: alerts when checks keep failing and sends a periodic "still alive" heartbeat.

import { PRIORITY } from './evaluate.js';

const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const REPEAT_ALERT_EVERY_N_THRESHOLDS = 12;
// One source failing while the other still works is reported once it has lasted about an hour (at a 5-minute rhythm).
export const DEGRADED_ALERT_AFTER_RUNS = 12;

function downEvent(consecutiveFailures, errors) {
  return {
    type: 'MONITOR_DOWN',
    priority: PRIORITY.HIGH,
    tags: ['warning'],
    title: 'Zara takip ÇALIŞMIYOR',
    message: `Son ${consecutiveFailures} kontrol başarısız. Bu sürede indirim kaçabilir.\n${errors.join('\n')}`,
    url: null,
  };
}

function recoveredEvent() {
  return {
    type: 'MONITOR_RECOVERED',
    priority: PRIORITY.NORMAL,
    tags: ['white_check_mark'],
    title: 'Zara takip yeniden çalışıyor',
    message: 'Kontroller tekrar başarılı.',
    url: null,
  };
}

function gapEvent(gapMinutes) {
  const duration = gapMinutes >= 120 ? `${Math.round(gapMinutes / 60)} saat` : `${Math.round(gapMinutes)} dakika`;
  return {
    type: 'MONITOR_GAP',
    priority: PRIORITY.HIGH,
    tags: ['hourglass'],
    title: `Zara takip ${duration} çalışmadı`,
    message: 'Bu sürede hiçbir kontrol yapılmadı; arada olan bir indirim kaçmış olabilir. İzleme şimdi yeniden çalışıyor.',
    url: null,
  };
}

function degradedEvent(runs, warnings) {
  return {
    type: 'MONITOR_DEGRADED',
    priority: PRIORITY.NORMAL,
    tags: ['warning'],
    title: 'Zara takip kısmen çalışıyor',
    message: `Son ${runs} kontrolde bir kaynak hata verdi. Takip diğer kaynakla sürüyor ama yedeği yok.\n${warnings.join('\n')}`,
    url: null,
  };
}

/**
 * The very first heartbeat also means the saved state was empty: a fresh install, or a lost state
 * (a cache miss on the server). It says so, silently: a cache outage must not ring the phone every run.
 */
function heartbeatEvent(isFirst, summaryLines) {
  return {
    type: 'HEARTBEAT',
    priority: PRIORITY.LOW,
    tags: ['green_heart'],
    title: isFirst ? 'Zara takip sistemi kuruldu ve çalışıyor' : 'Zara takip çalışıyor (günlük durum)',
    message: isFirst ? `Kayıt sıfırdan başladı (ilk kurulum ya da kayıt kaybı).\n${summaryLines.join('\n')}` : summaryLines.join('\n'),
    url: null,
  };
}

/**
 * @param {object} input
 * @param {object} [input.previous]     health state from the previous run
 * @param {string[]} input.errors       watches that could not be checked at all this run (empty = healthy)
 * @param {string[]} [input.warnings]   one source of a watch failed, the watch was still checked
 * @param {number} input.gapAlertMinutes   a pause between two runs at least this long is reported
 * @param {string[]} input.summaryLines one line per watch, used in the heartbeat
 */
export function evaluateHealth({ previous: savedHealth, errors, warnings = [], now, failureThreshold, heartbeatHours, gapAlertMinutes, summaryLines }) {
  const previous = savedHealth ?? {};
  const healthy = errors.length === 0;
  const consecutiveFailures = healthy ? 0 : (previous.consecutiveFailures ?? 0) + 1;
  const consecutiveDegraded = healthy && warnings.length > 0 ? (previous.consecutiveDegraded ?? 0) + 1 : 0;
  const events = [];
  let alerted = previous.alerted === true;
  let lastHeartbeatAt = previous.lastHeartbeatAt ?? null;

  // The watcher itself was not running (PC off, scheduler stalled): say so as soon as it is back.
  const gapMinutes = previous.lastRunAt ? (now - previous.lastRunAt) / MS_PER_MINUTE : 0;
  if (gapMinutes >= gapAlertMinutes) events.push(gapEvent(gapMinutes));

  if (!healthy) {
    const isFirstAlert = consecutiveFailures === failureThreshold;
    const isRepeatAlert = consecutiveFailures % (failureThreshold * REPEAT_ALERT_EVERY_N_THRESHOLDS) === 0;
    if (isFirstAlert || isRepeatAlert) {
      events.push(downEvent(consecutiveFailures, errors));
      alerted = true;
    }
  } else {
    if (alerted) {
      events.push(recoveredEvent());
      alerted = false;
    }
    if (consecutiveDegraded === DEGRADED_ALERT_AFTER_RUNS) events.push(degradedEvent(consecutiveDegraded, warnings));
    const heartbeatDue = lastHeartbeatAt === null || now - lastHeartbeatAt >= heartbeatHours * MS_PER_HOUR;
    if (heartbeatDue) {
      events.push(heartbeatEvent(lastHeartbeatAt === null, summaryLines));
      lastHeartbeatAt = now;
    }
  }

  return { events, next: { consecutiveFailures, consecutiveDegraded, alerted, lastHeartbeatAt, lastRunAt: now } };
}
