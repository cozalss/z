import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const EMPTY_STATE = Object.freeze({ watches: {}, health: {} });
const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 150;

/**
 * Loads the saved state. A missing file is a normal first run; a corrupt file is set aside
 * (not deleted) so one bad write can never stop the monitor.
 * @returns {Promise<{ state: object, warning: string | null }>}
 */
export async function loadState(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { state: { ...EMPTY_STATE }, warning: null };
    throw new Error(`Durum dosyası okunamadı (${path}): ${error.message}`);
  }

  try {
    const parsed = JSON.parse(text);
    return { state: { watches: parsed.watches ?? {}, health: parsed.health ?? {} }, warning: null };
  } catch {
    const backupPath = `${path}.bozuk-${Date.now()}`;
    await rename(path, backupPath);
    return { state: { ...EMPTY_STATE }, warning: `Durum dosyası bozuktu, ${backupPath} olarak ayrıldı ve sıfırdan başlandı.` };
  }
}

/** Writes via a temp file + rename so a crash mid-write cannot leave a half-written state. */
export async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(tempPath, path);
      return;
    } catch (error) {
      // On Windows an antivirus or indexer can hold the file for a moment.
      if (attempt >= RENAME_ATTEMPTS) throw new Error(`Durum dosyası kaydedilemedi (${path}): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS * attempt));
    }
  }
}
