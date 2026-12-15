import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_LOG_BYTES = 1_000_000;

async function trimIfTooLarge(path) {
  const { size } = await stat(path);
  if (size <= MAX_LOG_BYTES) return;
  const lines = (await readFile(path, 'utf8')).split('\n');
  await writeFile(path, lines.slice(Math.floor(lines.length / 2)).join('\n'), 'utf8');
}

/**
 * One message, one line. Text from Zara (product names, error bodies) ends up in messages, and on
 * GitHub Actions a log line starting with "::" is read as a workflow command.
 */
export function toLogLine(message) {
  return String(message).replace(/\r\n|\r|\n/g, ' | '); // a lone CR also ends a line for some readers
}

/** Logs to stdout and, when a path is given, to a size-capped log file. */
export function createLogger({ filePath = null, now = () => new Date() } = {}) {
  async function write(level, message) {
    const line = `${now().toISOString()} [${level}] ${toLogLine(message)}\n`;
    process.stdout.write(line);
    if (!filePath) return;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      await appendFile(filePath, line, 'utf8');
      await trimIfTooLarge(filePath);
    } catch (error) {
      process.stderr.write(`Günlük dosyasına yazılamadı: ${error.message}\n`);
    }
  }

  return {
    info: (message) => write('BİLGİ', message),
    warn: (message) => write('UYARI', message),
    error: (message) => write('HATA', message),
  };
}
