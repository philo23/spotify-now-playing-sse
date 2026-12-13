import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readSettings, storeSettings } from '../settings.ts';

describe('settings', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'spotify-now-playing-settings-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('stores and reads back the refresh token', async () => {
    const filePath = join(directory, 'nested', 'settings.json');

    assert.deepEqual(await readSettings(filePath), { refreshToken: '' });

    await storeSettings(filePath, { refreshToken: 'refresh-token' });

    assert.deepEqual(await readSettings(filePath), {
      refreshToken: 'refresh-token',
    });
    assert.deepEqual(await readdir(join(directory, 'nested')), [
      'settings.json',
    ]);
  });

  it('removes the temporary file when the write fails', async () => {
    // Renaming a file over a non-empty directory fails.
    const filePath = join(directory, 'settings.json');
    await mkdir(join(filePath, 'occupied'), { recursive: true });

    await assert.rejects(
      storeSettings(filePath, { refreshToken: 'refresh-token' }),
    );

    assert.deepEqual(await readdir(directory), ['settings.json']);
  });
});
