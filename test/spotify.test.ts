import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  currentlyPlaying,
  fetchAccessToken,
  fetchRefreshToken,
} from '../spotify.ts';

describe('Spotify requests', () => {
  const originalFetch = globalThis.fetch;
  let requests: { url: string; init: RequestInit | undefined }[];

  beforeEach(() => {
    requests = [];
    globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return Response.json({
        access_token: 'access-token',
        expires_in: 3_600,
        refresh_token: 'refresh-token',
      });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('gives every request a timeout', async () => {
    await fetchAccessToken({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      code: 'code',
      redirectUri: 'http://127.0.0.1:3000/return',
    });
    await fetchRefreshToken({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      refreshToken: 'refresh-token',
    });
    await currentlyPlaying({ accessToken: 'access-token' });

    assert.equal(requests.length, 3);

    for (const { url, init } of requests) {
      assert.ok(init?.signal instanceof AbortSignal, `no signal for ${url}`);
      assert.equal(init.signal.aborted, false);
    }
  });
});
