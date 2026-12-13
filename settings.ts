import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface StoredSettings {
  refreshToken: string;
}

export async function readSettings(filePath: string): Promise<StoredSettings> {
  try {
    const contents = await readFile(filePath, 'utf8');
    return parseSettings(contents);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { refreshToken: '' };
    }

    throw error;
  }
}

export async function storeSettings(
  filePath: string,
  settings: StoredSettings,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  try {
    await writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tempPath, filePath);
  } catch (error) {
    // Don't leave a copy of the token behind; the write is retried later
    // under a new name.
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function parseSettings(contents: string): StoredSettings {
  const data = JSON.parse(contents) as Partial<StoredSettings>;

  if (typeof data.refreshToken !== 'string') {
    throw new Error(`Invalid settings file format`);
  }

  return {
    refreshToken: data.refreshToken,
  };
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
