// The real entry point (src/run.js) as GitHub Actions runs it: exit code, the outcome handed to the
// dead-man switch step, and what reaches Telegram. Each test runs a copy of the project in a temp folder.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STUB = pathToFileURL(join(ROOT, 'test', 'support', 'fetch-stub.mjs')).href;
const RUN_TIMEOUT_MS = 30_000;

const CONFIG = {
  store: { id: 11766, country: 'tr', lang: 'tr', language: 'tr-TR' },
  failureThreshold: 3,
  watches: [{ id: 'hedef', type: 'product', label: 'Hedef', seoId: '06318023', ref: '6318/023', slug: 'kisa-suni-kurk-kaban', colorIds: ['700'], targetPrice: 800 }],
  notify: { telegram: { enabled: false }, ntfy: { enabled: false }, pushover: { enabled: false }, windowsToast: false },
};

async function withProject(run, config = CONFIG) {
  const dir = await mkdtemp(join(tmpdir(), 'zara-run-'));
  try {
    await cp(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'package.json'), '{ "type": "module" }\n', 'utf8');
    await writeFile(join(dir, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config), 'utf8');
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs the watcher once like the workflow does, and returns its exit code, hand-over and Telegram traffic. */
function runWatcher(dir, { args = [], env = {} } = {}) {
  const output = join(dir, 'github-output');
  const log = join(dir, 'telegram.log');
  const childEnv = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    GITHUB_ACTIONS: 'true',
    GITHUB_OUTPUT: output,
    ZARA_DEFER_PING: 'true',
    ZARA_TELEGRAM_TOKEN: `123456:${'a'.repeat(35)}`,
    ZARA_TELEGRAM_CHAT_ID: '42',
    STUB_LOG: log,
    ...env,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', STUB, join(dir, 'src', 'run.js'), ...args], { cwd: dir, env: childEnv, timeout: RUN_TIMEOUT_MS }, async (error, stdout) => {
      const read = (path) => readFile(path, 'utf8').catch(() => '');
      const telegram = (await read(log)).split('\n').filter(Boolean).map((line) => JSON.parse(line).text);
      resolve({ code: error ? error.code : 0, stdout, handedOver: await read(output), telegram });
    });
  });
}

const exists = (path) => stat(path).then(() => true, () => false);

test('a healthy run exits 0, saves the state, and hands "success" to the dead-man switch step', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir);

    assert.equal(run.code, 0);
    assert.equal(run.handedOver, 'ping=success\n');
    assert.equal(run.telegram.length, 1);
    assert.match(run.telegram[0], /kuruldu/);
    assert.equal(await exists(join(dir, 'data', 'state.json')), true);

    const again = await runWatcher(dir);
    assert.equal(again.code, 0);
    assert.deepEqual(again.telegram, run.telegram, 'the second run is silent: the state carried over');
  });
});

test('a lost status note only warns: the run stays green and still proves life', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir, { env: { STUB_TELEGRAM: 'blocked' } });

    assert.equal(run.code, 0);
    assert.equal(run.handedOver, 'ping=success\n');
    assert.match(run.stdout, /::warning::Telegram'a ulaşmadı/);
  });
});

test('a run that cannot reach Zara stays green but hands over "skip": no proof of life', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir, { env: { STUB_ZARA: 'down' } });

    assert.equal(run.code, 0);
    assert.equal(run.handedOver, 'ping=skip\n');
    assert.deepEqual(run.telegram, []);
  });
});

test('three runs without Zara send the "not working" alert once and still stay green', async () => {
  await withProject(async (dir) => {
    const runs = [];
    for (let attempt = 0; attempt < 4; attempt += 1) runs.push(await runWatcher(dir, { env: { STUB_ZARA: 'down' } }));

    assert.deepEqual(runs.map((run) => run.code), [0, 0, 0, 0], 'no GitHub e-mail on every run of an outage');
    assert.equal(runs[3].telegram.filter((text) => /ÇALIŞMIYOR/.test(text)).length, 1);
  });
});

test('a dry run changes nothing and tells the dead-man switch nothing', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir, { args: ['--dry-run'] });

    assert.equal(run.code, 0);
    assert.equal(run.handedOver, '');
    assert.deepEqual(run.telegram, []);
    assert.equal(await exists(join(dir, 'data')), false);
  });
});

test('an unreadable config exits 1 and hands nothing over, so the dead-man switch raises the alarm', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir);

    assert.equal(run.code, 1);
    assert.equal(run.handedOver, '');
  }, '{ bozuk json');
});

test('the test notification reaches Telegram even when no sample product can be found', async () => {
  await withProject(async (dir) => {
    const run = await runWatcher(dir, { args: ['--test-notify'] });

    assert.equal(run.code, 0);
    assert.equal(run.telegram.length, 1);
    assert.match(run.telegram[0], /test bildirimi/);
    assert.equal(run.handedOver, '', 'a test is no check: the dead-man switch hears nothing');
  });
});
