// One-time Telegram pairing:  node src/telegram-setup.js <BotFather token>
// Finds the chat that wrote to the bot, saves token + chat id to config.local.json, sends a test message.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TELEGRAM_TOKEN_PATTERN, localConfigPath } from './config.js';

// Secrets go to the git-ignored config.local.json, never to config.json.
const LOCAL_CONFIG_PATH = localConfigPath(join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json'));
const TIMEOUT_MS = 15_000;

const print = (line) => process.stdout.write(`${line}\n`);

async function callTelegram(token, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null);
  if (!data?.ok) throw new Error(`Telegram ${method} başarısız: ${data?.description ?? `HTTP ${response.status}`}`);
  return data.result;
}

/** The newest private chat that sent the bot a message, or null when nobody has written yet. */
export function findPrivateChat(updates) {
  const chats = updates.map((update) => update.message?.chat).filter((chat) => chat?.type === 'private');
  return chats.at(-1) ?? null;
}

async function main() {
  // The token may come from the environment so it does not end up in the shell history.
  const token = process.argv[2] ?? process.env.ZARA_TELEGRAM_TOKEN ?? '';
  if (!TELEGRAM_TOKEN_PATTERN.test(token)) {
    throw new Error('Kullanım: node src/telegram-setup.js <BotFather token>  (biçim: 123456789:ABC...)');
  }

  const bot = await callTelegram(token, 'getMe');
  const chat = findPrivateChat(await callTelegram(token, 'getUpdates', { allowed_updates: ['message'] }));
  if (!chat) {
    print(`Bot bulundu: @${bot.username}. Henüz ona mesaj yazılmamış.`);
    print(`Telegram'da @${bot.username} sohbetini aç, "Başlat" (/start) de, sonra bu komutu tekrar çalıştır.`);
    process.exitCode = 2;
    return;
  }

  const existing = await readFile(LOCAL_CONFIG_PATH, 'utf8').then((text) => JSON.parse(text.replace(/^\uFEFF/, '')), () => ({}));
  const updated = { ...existing, notify: { ...existing.notify, telegram: { enabled: true, token, chatId: String(chat.id) } } };
  await writeFile(LOCAL_CONFIG_PATH, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

  await callTelegram(token, 'sendMessage', {
    chat_id: chat.id,
    text: 'Zara takip bağlandı ✅\n\nİndirim ve hedef fiyat alarmları bu sohbete gelecek.',
  });
  print(`Tamam: @${bot.username} bağlandı, test mesajı gönderildi. Sohbet kimliği (chat id): ${chat.id}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
