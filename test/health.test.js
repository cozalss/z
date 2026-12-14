import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluateHealth } from '../src/health.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const BASE = { failureThreshold: 3, heartbeatHours: 24, gapAlertMinutes: 60, summaryLines: ['Hedef: listede yok'] };

const types = (result) => result.events.map((event) => event.type);

test('sends a first heartbeat on the very first healthy run', () => {
  const result = evaluateHealth({ ...BASE, previous: {}, errors: [], now: NOW });

  assert.deepEqual(types(result), ['HEARTBEAT']);
  assert.match(result.events[0].title, /kuruldu/);
  assert.equal(result.events[0].priority, 2, 'a reset is announced silently, so a cache outage cannot ring every run');
  assert.match(result.events[0].message, /sıfırdan/);
  assert.equal(result.next.lastHeartbeatAt, NOW);
});

test('sends the heartbeat only once per heartbeat period', () => {
  const previous = { consecutiveFailures: 0, alerted: false, lastHeartbeatAt: NOW };

  assert.deepEqual(types(evaluateHealth({ ...BASE, previous, errors: [], now: NOW + 23 * HOUR })), []);
  assert.deepEqual(types(evaluateHealth({ ...BASE, previous, errors: [], now: NOW + 24 * HOUR })), ['HEARTBEAT']);
});

test('alerts exactly when failures reach the threshold, not before or after', () => {
  let previous = { lastHeartbeatAt: NOW };
  const seen = [];
  for (let run = 1; run <= 5; run += 1) {
    const result = evaluateHealth({ ...BASE, previous, errors: ['Arama HTTP 403 döndü'], now: NOW + run });
    seen.push(types(result));
    previous = result.next;
  }

  assert.deepEqual(seen, [[], [], ['MONITOR_DOWN'], [], []]);
  assert.equal(previous.consecutiveFailures, 5);
  assert.equal(previous.alerted, true);
});

test('repeats the down alert during a long outage', () => {
  const previous = { consecutiveFailures: BASE.failureThreshold * 12 - 1, alerted: true, lastHeartbeatAt: NOW };

  assert.deepEqual(types(evaluateHealth({ ...BASE, previous, errors: ['x'], now: NOW })), ['MONITOR_DOWN']);
});

test('announces recovery once after an alerted outage and resets the counter', () => {
  const previous = { consecutiveFailures: 7, alerted: true, lastHeartbeatAt: NOW };

  const result = evaluateHealth({ ...BASE, previous, errors: [], now: NOW + HOUR });

  assert.deepEqual(types(result), ['MONITOR_RECOVERED']);
  assert.equal(result.next.consecutiveFailures, 0);
  assert.equal(result.next.alerted, false);
});

test('does not send a heartbeat while failing', () => {
  const result = evaluateHealth({ ...BASE, previous: {}, errors: ['x'], now: NOW });

  assert.deepEqual(types(result), []);
  assert.equal(result.next.lastHeartbeatAt, null);
});

test('a source failing while the other still works is not an outage, but is reported once after an hour', async () => {
  const { DEGRADED_ALERT_AFTER_RUNS } = await import('../src/health.js');
  let previous = { lastHeartbeatAt: NOW };
  const seen = [];
  for (let run = 1; run <= DEGRADED_ALERT_AFTER_RUNS + 2; run += 1) {
    const result = evaluateHealth({ ...BASE, previous, errors: [], warnings: ['Hedef: Ürün sayfası HTTP 403 döndü'], now: NOW + run });
    seen.push(...types(result));
    previous = result.next;
  }

  assert.deepEqual(seen, ['MONITOR_DEGRADED'], 'one calm notice, never MONITOR_DOWN');
  assert.equal(previous.consecutiveFailures, 0);
  const clean = evaluateHealth({ ...BASE, previous, errors: [], now: NOW + 100 });
  assert.equal(clean.next.consecutiveDegraded, 0, 'a clean run starts the count again');
});

test('a null health state from an old or damaged file is treated as empty', () => {
  assert.deepEqual(types(evaluateHealth({ ...BASE, previous: null, errors: [], now: NOW })), ['HEARTBEAT']);
});

test('reports a pause between runs once it reaches the gap threshold', () => {
  const previous = { lastHeartbeatAt: NOW, lastRunAt: NOW };
  const after = (minutes) => types(evaluateHealth({ ...BASE, previous, errors: [], now: NOW + minutes * 60_000 }));

  assert.deepEqual(after(59), []);
  assert.deepEqual(after(60), ['MONITOR_GAP']);
});
