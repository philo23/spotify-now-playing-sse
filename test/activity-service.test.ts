import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SpotifyActivityService,
  type ActivityEvent,
  type SpotifyClient,
} from '../activity-service.ts';
import type { AppConfig } from '../config.ts';
import { SpotifyApiError } from '../spotify.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    allowStatic: false,
    appUrl: 'http://127.0.0.1:3000/',
    redirectUri: 'http://127.0.0.1:3000/return',
    trustProxy: false,
    sseAllowOrigins: '*',
    exposePausedPlayback: false,
    hideExplicit: false,
    stateCookieSecure: false,
    spotifyClientId: 'client-id',
    spotifyClientSecret: 'client-secret',
    storedSettingsFile: '/tmp/settings.json',
    ...overrides,
  };
}

function makePlayback({
  id = 'track-1',
  isPlaying = true,
  progress = 12_000,
  explicit = false,
}: {
  id?: string;
  isPlaying?: boolean;
  progress?: number;
  explicit?: boolean;
} = {}) {
  return {
    is_playing: isPlaying,
    progress_ms: progress,
    item: {
      id,
      name: `Track ${id}`,
      duration_ms: 180_000,
      track_number: 2,
      explicit,
      artists: [{ id: 'artist-1', name: 'Artist One', ignored: true }],
      album: {
        id: 'album-1',
        name: 'Album One',
        images: [
          {
            width: 640,
            height: 640,
            url: 'https://example.com/art.jpg',
          },
        ],
        total_tracks: 10,
      },
    },
  };
}

function refreshingSpotifyClient(
  overrides: Partial<SpotifyClient> = {},
): SpotifyClient {
  return unusedSpotifyClient({
    async fetchRefreshToken() {
      return {
        access_token: 'access-token',
        expires_in: 3_600,
      };
    },
    ...overrides,
  });
}

function recordingLogger() {
  const errors: unknown[][] = [];
  return {
    errors,
    logger: {
      log() {},
      error(...values: unknown[]) {
        errors.push(values);
      },
    },
  };
}

const flushPromises = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

const NULL_EVENTS: ActivityEvent[] = [
  { event: 'track', data: 'null' },
  { event: 'state', data: 'null' },
  { event: 'progress', data: 'null' },
];

function unusedSpotifyClient(
  overrides: Partial<SpotifyClient> = {},
): SpotifyClient {
  return {
    async fetchAccessToken() {
      throw new Error('Unexpected access-token exchange');
    },
    async fetchRefreshToken() {
      throw new Error('Unexpected refresh-token exchange');
    },
    async currentlyPlaying() {
      throw new Error('Unexpected playback request');
    },
    ...overrides,
  };
}

describe('SpotifyActivityService', () => {
  it('completes authorisation and reuses the access token', async () => {
    let now = 1_000;
    const storedRefreshTokens: string[] = [];
    let playbackRequests = 0;
    let refreshRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: '' },
      now: () => now,
      generateSecret: () => 'generated-secret',
      spotify: unusedSpotifyClient({
        async fetchAccessToken(options) {
          assert.equal(options.code, 'authorisation-code');
          assert.equal(options.clientId, 'client-id');
          return {
            access_token: 'access-token',
            expires_in: 3_600,
            refresh_token: 'refresh-token',
          };
        },
        async fetchRefreshToken() {
          refreshRequests += 1;
          return {
            access_token: 'unexpected',
            expires_in: 3_600,
          };
        },
        async currentlyPlaying() {
          playbackRequests += 1;
          return makePlayback();
        },
      }),
      async storeSettings(settings) {
        storedRefreshTokens.push(settings.refreshToken);
      },
    });

    assert.equal(service.getSetupSecret(), 'generated-secret');

    await service.completeAuthorisation('authorisation-code');

    assert.equal(service.getSetupSecret(), null);
    assert.deepEqual(storedRefreshTokens, ['refresh-token']);
    assert.deepEqual(service.getStatus(), {
      hasAccessToken: true,
      hasRefreshToken: true,
      expiresAt: 3_601_000,
      hasExpired: false,
      connections: 0,
    });

    const subscription = await service.subscribe(() => {});
    now += 1_000;
    await service.checkActivity();
    subscription.unsubscribe();

    assert.equal(refreshRequests, 0);
    assert.equal(playbackRequests, 2);
  });

  it('makes no Spotify requests for a routine check while idle', async () => {
    const { errors, logger } = recordingLogger();
    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => 10_000,
      logger,
      // Any request throws.
      spotify: unusedSpotifyClient(),
      async storeSettings() {
        throw new Error('Unexpected settings write');
      },
    });

    await service.checkActivity();

    assert.deepEqual(errors, []);
    assert.equal(service.getStatus().hasAccessToken, false);
  });

  it('refreshes and persists a rotated token', async () => {
    const storedRefreshTokens: string[] = [];
    let playbackRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'old-refresh-token' },
      now: () => 10_000,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken(options) {
          assert.equal(options.refreshToken, 'old-refresh-token');
          return {
            access_token: 'new-access-token',
            expires_in: 3_600,
            refresh_token: 'new-refresh-token',
          };
        },
        async currentlyPlaying() {
          playbackRequests += 1;
          return makePlayback();
        },
      }),
      async storeSettings(settings) {
        storedRefreshTokens.push(settings.refreshToken);
      },
    });

    await service.checkActivity(true);

    assert.deepEqual(storedRefreshTokens, ['new-refresh-token']);
    assert.equal(playbackRequests, 1);
    assert.equal(service.getStatus().hasAccessToken, true);
  });

  it('writes the refresh token only when it changes', async () => {
    let now = 10_000;
    let nextRefreshToken: string | undefined;
    let failNextWrite = false;
    const storedRefreshTokens: string[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token-1' },
      now: () => now,
      logger: recordingLogger().logger,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          return {
            access_token: 'access-token',
            expires_in: 3_600,
            refresh_token: nextRefreshToken,
          };
        },
        async currentlyPlaying() {
          return makePlayback();
        },
      }),
      async storeSettings(settings) {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('Disk full');
        }

        storedRefreshTokens.push(settings.refreshToken);
      },
    });

    // Each step lets the access token expire, so every check refreshes it.
    const refresh = async () => {
      now += 3_600_000;
      await service.checkActivity(true);
    };

    // Not rotated: omitted, then returned unchanged.
    await refresh();
    nextRefreshToken = 'refresh-token-1';
    await refresh();
    assert.deepEqual(storedRefreshTokens, []);

    nextRefreshToken = 'refresh-token-2';
    await refresh();
    await refresh();
    assert.deepEqual(storedRefreshTokens, ['refresh-token-2']);

    // A failed write is retried even though the next refresh doesn't rotate.
    nextRefreshToken = 'refresh-token-3';
    failNextWrite = true;
    await refresh();
    nextRefreshToken = undefined;
    await refresh();
    assert.deepEqual(storedRefreshTokens, [
      'refresh-token-2',
      'refresh-token-3',
    ]);
  });

  it('broadcasts changed events in order and emits null transitions', async () => {
    let playback: unknown = makePlayback();
    const events: ActivityEvent[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig({ exposePausedPlayback: true }),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => 10_000,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          return {
            access_token: 'access-token',
            expires_in: 3_600,
          };
        },
        async currentlyPlaying() {
          return playback;
        },
      }),
      async storeSettings() {},
    });

    const subscription = await service.subscribe((event) => {
      events.push(event);
    });

    assert.equal(service.getStatus().connections, 1);
    assert.deepEqual(
      events.map(({ event }) => event),
      ['track', 'state', 'progress'],
    );
    assert.equal(events[1]?.data, '"playing"');
    assert.equal(events[2]?.data, '12000');
    events.length = 0;

    playback = makePlayback({ progress: 13_000 });
    await service.checkActivity();
    assert.deepEqual(events, [{ event: 'progress', data: '13000' }]);

    events.length = 0;
    playback = null;
    await service.checkActivity();
    assert.deepEqual(events, NULL_EVENTS);

    subscription.unsubscribe();
    assert.equal(service.getStatus().connections, 0);
  });

  it('refreshes a stale cache and returns a full snapshot even when nothing changed', async () => {
    let now = 10_000;
    let playbackRequests = 0;
    const events: ActivityEvent[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          return {
            access_token: 'access-token',
            expires_in: 3_600,
          };
        },
        async currentlyPlaying() {
          playbackRequests += 1;
          return makePlayback({ progress: now });
        },
      }),
      async storeSettings() {},
    });

    // Prime the cache, then let it go stale while nobody is connected.
    await service.checkActivity(true);
    now += 60_000;

    const subscription = await service.subscribe((event) => {
      events.push(event);
    });

    assert.equal(playbackRequests, 2);
    assert.deepEqual(events, [
      {
        event: 'track',
        data: JSON.stringify(service.getCurrentActivity()?.track),
      },
      { event: 'state', data: '"playing"' },
      { event: 'progress', data: '70000' },
    ]);
    subscription.unsubscribe();
  });

  it('does not register a subscriber that aborts during the refresh', async () => {
    let resolvePlayback!: (value: unknown) => void;
    const events: ActivityEvent[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => 10_000,
      spotify: refreshingSpotifyClient({
        currentlyPlaying() {
          return new Promise((resolve) => {
            resolvePlayback = resolve;
          });
        },
      }),
      async storeSettings() {},
    });

    const abortController = new AbortController();
    const subscribing = service.subscribe(
      (event) => {
        events.push(event);
      },
      { signal: abortController.signal },
    );

    await flushPromises();
    abortController.abort();
    resolvePlayback(makePlayback());
    const subscription = await subscribing;

    assert.deepEqual(events, []);
    assert.equal(service.getStatus().connections, 0);
    assert.notEqual(service.getCurrentActivity(), null);
    subscription.unsubscribe();
  });

  it('filters paused and explicit playback according to config', async () => {
    for (const testCase of [
      {
        config: makeConfig(),
        playback: makePlayback({ isPlaying: false }),
      },
      {
        config: makeConfig({ hideExplicit: true }),
        playback: makePlayback({ explicit: true }),
      },
    ]) {
      const events: ActivityEvent[] = [];
      const service = new SpotifyActivityService({
        config: testCase.config,
        initialSettings: { refreshToken: 'refresh-token' },
        now: () => 10_000,
        spotify: unusedSpotifyClient({
          async fetchRefreshToken() {
            return {
              access_token: 'access-token',
              expires_in: 3_600,
            };
          },
          async currentlyPlaying() {
            return testCase.playback;
          },
        }),
        async storeSettings() {},
      });

      const subscription = await service.subscribe((event) => {
        events.push(event);
      });
      await service.checkActivity();
      subscription.unsubscribe();

      assert.equal(service.getCurrentActivity(), null);
      assert.deepEqual(events, []);
    }
  });

  it('keeps the last activity through failures and backs off between retries', async () => {
    let now = 10_000;
    let shouldFail = false;
    let playbackRequests = 0;
    const events: ActivityEvent[] = [];
    const { errors, logger } = recordingLogger();

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      logger,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          playbackRequests += 1;

          if (shouldFail) {
            throw new Error('Spotify unavailable');
          }

          return makePlayback();
        },
      }),
      async storeSettings() {},
    });

    await service.subscribe((event) => {
      events.push(event);
    });
    events.length = 0;

    shouldFail = true;
    await service.checkActivity();
    assert.equal(playbackRequests, 2);
    assert.equal(errors.length, 1);
    // No flicker to "nothing playing" on a single failure.
    assert.deepEqual(events, []);
    assert.notEqual(service.getCurrentActivity(), null);

    // Backoff doubles: retry allowed after 1s, then 2s, then 4s.
    for (const [advanceMs, expectedRequests] of [
      [500, 2],
      [500, 3],
      [1_000, 3],
      [1_000, 4],
      [3_000, 4],
      [1_000, 5],
    ] as const) {
      now += advanceMs;
      await service.checkActivity();
      assert.equal(playbackRequests, expectedRequests, `at ${now}`);
    }

    shouldFail = false;
    now += 8_000;
    await service.checkActivity();
    assert.equal(playbackRequests, 6);
    assert.deepEqual(events, []);

    // Back to the normal rate after a success.
    now += 1_000;
    await service.checkActivity();
    assert.equal(playbackRequests, 7);
  });

  it('clears the activity once failures outlast the grace period', async () => {
    let now = 10_000;
    let shouldFail = false;
    const events: ActivityEvent[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      logger: recordingLogger().logger,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          if (shouldFail) {
            throw new Error('Spotify unavailable');
          }

          return makePlayback();
        },
      }),
      async storeSettings() {},
    });

    await service.subscribe((event) => {
      events.push(event);
    });
    events.length = 0;

    shouldFail = true;
    now += 30_000;
    await service.checkActivity();
    assert.deepEqual(events, []);

    now += 1_001;
    await service.checkActivity();
    assert.deepEqual(events, NULL_EVENTS);
    assert.equal(service.getCurrentActivity(), null);
  });

  it('waits as long as a rate-limit response asks', async () => {
    let now = 10_000;
    let playbackRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      logger: recordingLogger().logger,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          playbackRequests += 1;
          throw new SpotifyApiError('Too many requests', 429, 30_000);
        },
      }),
      async storeSettings() {},
    });

    await service.checkActivity(true);
    assert.equal(playbackRequests, 1);

    // Forced checks, as a new subscriber makes, respect it too.
    now += 29_999;
    await service.checkActivity(true);
    assert.equal(playbackRequests, 1);

    now += 1;
    await service.checkActivity(true);
    assert.equal(playbackRequests, 2);
  });

  it('refreshes the access token after Spotify rejects it', async () => {
    let now = 10_000;
    let refreshRequests = 0;
    let rejectToken = true;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      logger: recordingLogger().logger,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          refreshRequests += 1;
          return {
            access_token: `token-${refreshRequests}`,
            expires_in: 3_600,
          };
        },
        async currentlyPlaying({ accessToken }) {
          if (rejectToken) {
            rejectToken = false;
            throw new SpotifyApiError('Unauthorized', 401);
          }

          assert.equal(accessToken, 'token-2');
          return makePlayback();
        },
      }),
      async storeSettings() {},
    });

    await service.checkActivity(true);
    assert.equal(refreshRequests, 1);

    now += 1_000;
    await service.checkActivity(true);
    assert.equal(refreshRequests, 2);
    assert.notEqual(service.getCurrentActivity(), null);
  });

  it('refreshes the access token shortly before it expires', async () => {
    let now = 10_000;
    let refreshRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          refreshRequests += 1;
          return { access_token: 'access-token', expires_in: 3_600 };
        },
        async currentlyPlaying() {
          return makePlayback();
        },
      }),
      async storeSettings() {},
    });

    await service.checkActivity(true);
    now += 3_540_000 - 1;
    await service.checkActivity(true);
    assert.equal(refreshRequests, 1);

    now += 1;
    await service.checkActivity(true);
    assert.equal(refreshRequests, 2);
  });

  it('treats playback without an item, such as an ad, as nothing playing', async () => {
    let playback: unknown = makePlayback();
    const events: ActivityEvent[] = [];
    const { errors, logger } = recordingLogger();

    const service = new SpotifyActivityService({
      config: makeConfig({ hideExplicit: true }),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => 10_000,
      logger,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          return playback;
        },
      }),
      async storeSettings() {},
    });

    await service.subscribe((event) => {
      events.push(event);
    });
    events.length = 0;

    playback = {
      is_playing: true,
      progress_ms: 5_000,
      currently_playing_type: 'ad',
      item: null,
    };
    await service.checkActivity();

    assert.deepEqual(errors, []);
    assert.deepEqual(events, NULL_EVENTS);
    assert.equal(service.getCurrentActivity(), null);
  });

  it('does not wait for subscribers and drops ones that throw', async () => {
    let progress = 12_000;
    const events: ActivityEvent[] = [];

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => 10_000,
      logger: recordingLogger().logger,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          return makePlayback({ progress });
        },
      }),
      async storeSettings() {},
    });

    // A subscriber whose writes never complete, as with a stalled client.
    const stalled = (() => new Promise<void>(() => {})) as () => void;
    await service.subscribe(stalled);
    await service.subscribe((event) => {
      events.push(event);
    });
    let throwing = false;
    await service.subscribe(() => {
      if (throwing) {
        throw new Error('Subscriber failed');
      }
    });
    events.length = 0;
    assert.equal(service.getStatus().connections, 3);

    throwing = true;
    progress = 13_000;
    await service.checkActivity();

    assert.deepEqual(events, [{ event: 'progress', data: '13000' }]);
    assert.equal(service.getStatus().connections, 2);
  });

  it('polls only while someone is subscribed', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    let now = 10_000;
    let playbackRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      spotify: unusedSpotifyClient({
        async fetchRefreshToken() {
          return { access_token: 'access-token', expires_in: 3_600 };
        },
        async currentlyPlaying() {
          playbackRequests += 1;
          return makePlayback({ progress: now });
        },
      }),
      async storeSettings() {},
    });

    const advance = async (ms: number) => {
      now += ms;
      context.mock.timers.tick(ms);
      await flushPromises();
    };

    service.start();
    await advance(5_000);
    assert.equal(playbackRequests, 0);

    const first = await service.subscribe(() => {});
    assert.equal(playbackRequests, 1);
    await advance(1_000);
    assert.equal(playbackRequests, 2);

    // A second subscriber doesn't start a second polling loop.
    const second = await service.subscribe(() => {});
    await advance(1_000);
    assert.equal(playbackRequests, 3);

    first.unsubscribe();
    await advance(1_000);
    assert.equal(playbackRequests, 4);

    second.unsubscribe();
    await advance(6_000);
    assert.equal(playbackRequests, 4);

    // Resubscribing to the now-stale cache refreshes it and restarts polling.
    const third = await service.subscribe(() => {});
    assert.equal(playbackRequests, 5);
    await advance(1_000);
    assert.equal(playbackRequests, 6);

    third.unsubscribe();
    service.stop();
  });

  it('polls less often while nothing is playing', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    let now = 10_000;
    let playbackRequests = 0;
    let playback: unknown = null;

    const service = new SpotifyActivityService({
      config: makeConfig({ exposePausedPlayback: true }),
      initialSettings: { refreshToken: 'refresh-token' },
      now: () => now,
      spotify: refreshingSpotifyClient({
        async currentlyPlaying() {
          playbackRequests += 1;
          return playback;
        },
      }),
      async storeSettings() {},
    });

    const advance = async (ms: number) => {
      now += ms;
      context.mock.timers.tick(ms);
      await flushPromises();
    };

    service.start();
    const subscription = await service.subscribe(() => {});
    assert.equal(playbackRequests, 1);

    // Nothing playing.
    await advance(1_000);
    assert.equal(playbackRequests, 1);
    await advance(2_000);
    assert.equal(playbackRequests, 2);

    // Playback starts, and is seen at the next idle poll.
    playback = makePlayback();
    await advance(3_000);
    assert.equal(playbackRequests, 3);
    await advance(1_000);
    assert.equal(playbackRequests, 4);

    // Paused playback doesn't move either.
    playback = makePlayback({ isPlaying: false });
    await advance(1_000);
    assert.equal(playbackRequests, 5);
    await advance(1_000);
    assert.equal(playbackRequests, 5);
    await advance(2_000);
    assert.equal(playbackRequests, 6);

    subscription.unsubscribe();
    service.stop();
  });

  it('does not overlap concurrent activity checks', async () => {
    let resolvePlayback!: (value: unknown) => void;
    const pendingPlayback = new Promise<unknown>((resolve) => {
      resolvePlayback = resolve;
    });
    let playbackRequests = 0;

    const service = new SpotifyActivityService({
      config: makeConfig(),
      initialSettings: { refreshToken: '' },
      now: () => 1_000,
      generateSecret: () => 'secret',
      spotify: unusedSpotifyClient({
        async fetchAccessToken() {
          return {
            access_token: 'access-token',
            expires_in: 3_600,
            refresh_token: 'refresh-token',
          };
        },
        async currentlyPlaying() {
          playbackRequests += 1;
          return pendingPlayback;
        },
      }),
      async storeSettings() {},
    });

    await service.completeAuthorisation('code');

    const firstCheck = service.checkActivity(true);
    const secondCheck = service.checkActivity(true);
    let secondCheckSettled = false;
    void secondCheck.then(() => {
      secondCheckSettled = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(playbackRequests, 1);
    // A concurrent caller waits for the in-flight check instead of returning
    // before it has finished.
    assert.equal(secondCheckSettled, false);
    resolvePlayback(makePlayback());
    await Promise.all([firstCheck, secondCheck]);
    assert.equal(playbackRequests, 1);
  });
});
