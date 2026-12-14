// Dead-man's switch: an outside service (healthchecks.io) alerts the phone through its own channel when
// its pings stop, which is the only way to learn that the watcher is not running at all.

import { appendFile } from 'node:fs/promises';

const PING_TIMEOUT_MS = 10_000;
const PING_ATTEMPTS = 2;
const OUTCOMES = new Set(['success', 'fail', 'skip']);

/**
 * success: every watch was checked; fail: alerts or state were lost (the switch alarms at once);
 * skip: Zara could not be checked, so no proof of life is sent and the switch alarms when its grace ends.
 */
export async function pingHealthcheck(url, outcome, logger, fetchImpl = fetch) {
  if (!url || outcome === 'skip') return;
  const target = new URL(url);
  if (outcome === 'fail') target.pathname = `${target.pathname.replace(/\/$/, '')}/fail`;
  let lastProblem = '';
  for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(target, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
      if (response.ok) return;
      lastProblem = `HTTP ${response.status}`;
    } catch (error) {
      lastProblem = error.message;
    }
  }
  await logger.warn(`Sağlık pingi gönderilemedi: ${lastProblem}`);
}

/**
 * On GitHub Actions the ping is sent by a later workflow step, once the state is confirmed saved in the
 * cache: a success ping before that point could hide a lost state. This hands the outcome to that step.
 * @returns {Promise<boolean>} whether the outcome was handed over (false: ping it here)
 */
export async function handOverPing(outcome, env = process.env) {
  if (env.ZARA_DEFER_PING !== 'true' || !env.GITHUB_OUTPUT) return false;
  if (!OUTCOMES.has(outcome)) throw new Error(`Bilinmeyen sağlık sonucu: ${outcome}`);
  await appendFile(env.GITHUB_OUTPUT, `ping=${outcome}\n`, 'utf8');
  return true;
}
