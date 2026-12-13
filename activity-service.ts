import { randomBytes } from 'node:crypto';
import type { AppConfig } from './config.ts';
import type { StoredSettings } from './settings.ts';
import {
  SpotifyApiError,
  type AccessTokenResponse,
  type RefreshTokenResponse,
} from './spotify.ts';

export interface Artist {
  id: string;
  name: string;
}

export interface AlbumArt {
  width: number;
  height: number;
  url: string;
}

export interface Album {
  id: string;
  name: string;
  images: AlbumArt[];
  total_tracks: number;
}

export interface Track {
  id: string;
  name: string;
  duration_ms: number;
  track_number: number;
  explicit: boolean;
  artists: Artist[];
  album: Album;
}

export interface Activity {
  is_playing: boolean;
  progress_ms: number;
  track: Track;
}

export interface ActivityEvent {
  event: 'track' | 'state' | 'progress';
  data: string;
}

export interface ActivityStatus {
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  expiresAt: number;
  hasExpired: boolean;
  connections: number;
}

export interface SpotifyClient {
  fetchAccessToken(options: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }): Promise<AccessTokenResponse>;
  fetchRefreshToken(options: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<RefreshTokenResponse>;
  currentlyPlaying(options: { accessToken: string }): Promise<unknown>;
}

/**
 * Called synchronously and never awaited, so a slow subscriber can't hold up
 * polling or other subscribers. It must buffer or drop events itself.
 */
export type ActivitySubscriber = (event: ActivityEvent) => void;

export interface ActivitySubscription {
  unsubscribe(): void;
}

export interface ServiceLogger {
  log(...values: unknown[]): void;
  error(...values: unknown[]): void;
}

export interface SpotifyActivityServiceOptions {
  config: AppConfig;
  initialSettings: StoredSettings;
  spotify: SpotifyClient;
  storeSettings(settings: StoredSettings): Promise<void>;
  now?: () => number;
  generateSecret?: () => string;
  logger?: ServiceLogger;
}

const ACTIVITY_CACHE_MAX_AGE_MS = 5_000;
// Progress only moves while something is playing. Otherwise poll less
// often, but still more often than the cache goes stale, so a client
// connecting while polling never waits on a refresh of its own.
const ACTIVITY_PLAYING_POLL_INTERVAL_MS = 1_000;
const ACTIVITY_IDLE_POLL_INTERVAL_MS = 3_000;
// How long to keep showing the last known activity while Spotify requests
// fail, before treating it as gone.
const ACTIVITY_ERROR_GRACE_MS = 30_000;
const MIN_FAILURE_BACKOFF_MS = 1_000;
const MAX_FAILURE_BACKOFF_MS = 60_000;
// Refresh the access token this long before it expires, so requests don't
// race its expiry.
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const CONNECTION_LOG_INTERVAL_MS = 60_000;

export class SpotifyActivityService {
  private readonly config: AppConfig;
  private readonly spotify: SpotifyClient;
  private readonly storeSettings: (settings: StoredSettings) => Promise<void>;
  private readonly now: () => number;
  private readonly generateSecret: () => string;
  private readonly logger: ServiceLogger;

  private setupSecret: string | null;
  private accessToken = '';
  private expiresAt = 0;
  private refreshToken: string;
  // The refresh token last written to the settings file.
  private storedRefreshToken: string;
  private currentActivity: Activity | null = null;
  private lastActivityRefreshAt = 0;
  private activityCheck: Promise<void> | undefined;
  private consecutiveFailures = 0;
  private retryNotBefore = 0;
  private readonly subscribers = new Set<ActivitySubscriber>();

  private isRunning = false;
  // True from scheduling a poll until the loop sees nobody is subscribed,
  // including while a poll's check is in flight.
  private isPolling = false;
  private pollTimeout: ReturnType<typeof setTimeout> | undefined;
  private connectionLogInterval: ReturnType<typeof setInterval> | undefined;

  constructor(options: SpotifyActivityServiceOptions) {
    this.config = options.config;
    this.spotify = options.spotify;
    this.storeSettings = options.storeSettings;
    this.now = options.now ?? Date.now;
    this.generateSecret =
      options.generateSecret ?? (() => randomBytes(32).toString('hex'));
    this.logger = options.logger ?? console;
    this.refreshToken = options.initialSettings.refreshToken;
    this.storedRefreshToken = this.refreshToken;
    this.setupSecret =
      this.refreshToken.length > 0 ? null : this.generateSecret();
  }

  getSetupSecret(): string | null {
    return this.setupSecret;
  }

  createOAuthState(): string {
    return this.generateSecret();
  }

  getStatus(): ActivityStatus {
    return {
      hasAccessToken: this.accessToken.length > 0,
      hasRefreshToken: this.refreshToken.length > 0,
      expiresAt: this.expiresAt,
      hasExpired: this.now() >= this.expiresAt,
      connections: this.subscribers.size,
    };
  }

  getCurrentActivity(): Activity | null {
    return this.currentActivity;
  }

  /**
   * The activity being sent to subscribers. Without any, polling stops and
   * the cache goes stale, so there's nothing current to report.
   */
  getStreamedActivity(): Activity | null {
    return this.subscribers.size > 0 ? this.currentActivity : null;
  }

  async completeAuthorisation(code: string): Promise<void> {
    const result = await this.spotify.fetchAccessToken({
      clientId: this.config.spotifyClientId,
      clientSecret: this.config.spotifyClientSecret,
      code,
      redirectUri: this.config.redirectUri,
    });

    this.setupSecret = null;
    this.accessToken = result.access_token;
    this.expiresAt = this.now() + result.expires_in * 1000;
    this.refreshToken = result.refresh_token;

    await this.persistRefreshToken();
  }

  /**
   * Registers a subscriber, first passing it a full snapshot of the current
   * activity. If the cache is stale (e.g. nobody was connected, so polling
   * was idle) it is refreshed first, so the snapshot is never built from
   * outdated data and never omitted just because nothing has changed.
   *
   * If `signal` aborts during that refresh, the subscriber is never
   * registered or called.
   */
  async subscribe(
    subscriber: ActivitySubscriber,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<ActivitySubscription> {
    if (this.isActivityCacheStale()) {
      await this.checkActivity(true);

      // We may have joined an in-flight, non-forced check that skipped the
      // Spotify request because there were no subscribers at the time.
      if (this.isActivityCacheStale()) {
        await this.checkActivity(true);
      }
    }

    if (signal?.aborted) {
      return { unsubscribe() {} };
    }

    // Send the snapshot and register synchronously, so no broadcast can
    // fall between the two or arrive ahead of the snapshot.
    if (this.currentActivity) {
      for (const event of allActivityEvents(this.currentActivity)) {
        subscriber(event);
      }
    }

    this.subscribers.add(subscriber);
    this.ensurePolling();

    return {
      unsubscribe: () => {
        this.removeSubscriber(subscriber);
      },
    };
  }

  checkActivity(force = false): Promise<void> {
    // Share an in-flight check rather than overlapping or silently skipping
    // it, so callers can rely on the check having finished when they resume.
    this.activityCheck ??= this.runActivityCheck(force).finally(() => {
      this.activityCheck = undefined;
    });

    return this.activityCheck;
  }

  private async runActivityCheck(force: boolean): Promise<void> {
    if (!force && this.subscribers.size === 0) {
      return;
    }

    // Still backing off after a failure, or Spotify asked us to wait.
    if (this.now() < this.retryNotBefore) {
      return;
    }

    let accessToken: string;

    try {
      accessToken = await this.getAccessToken();
    } catch (error) {
      this.logger.error('Failed to refresh access token', error);
      this.recordFailure(error);
      return;
    }

    if (!accessToken) {
      return;
    }

    let data: unknown;

    try {
      data = await this.spotify.currentlyPlaying({ accessToken });
    } catch (error) {
      this.logger.error('Failed to fetch currently playing track', error);

      if (error instanceof SpotifyApiError && error.status === 401) {
        // The token was rejected before it expired; get a new one next time.
        this.expiresAt = 0;
      }

      this.recordFailure(error);
      return;
    }

    this.consecutiveFailures = 0;
    this.retryNotBefore = 0;
    this.lastActivityRefreshAt = this.now();
    this.setActivity(formatActivity(data, this.config));
  }

  private recordFailure(error: unknown): void {
    this.consecutiveFailures += 1;

    const backoffMs = Math.min(
      MAX_FAILURE_BACKOFF_MS,
      MIN_FAILURE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1),
    );
    const retryAfterMs =
      error instanceof SpotifyApiError ? (error.retryAfterMs ?? 0) : 0;
    this.retryNotBefore = this.now() + Math.max(backoffMs, retryAfterMs);

    // Ride out brief outages on the last known activity rather than
    // flickering every client to "nothing playing", but don't keep showing
    // it once it's too old to trust.
    if (
      this.currentActivity &&
      this.now() - this.lastActivityRefreshAt > ACTIVITY_ERROR_GRACE_MS
    ) {
      this.setActivity(null);
    }
  }

  private setActivity(activity: Activity | null): void {
    const previousActivity = this.currentActivity;
    this.currentActivity = activity;
    this.broadcast(changedActivityEvents(previousActivity, activity));
  }

  start(): void {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;
    this.ensurePolling();

    this.connectionLogInterval = setInterval(() => {
      if (this.subscribers.size > 0) {
        this.logger.log(
          'Total activity stream connections:',
          this.subscribers.size,
        );
      }
    }, CONNECTION_LOG_INTERVAL_MS);
  }

  stop(): void {
    this.isRunning = false;
    this.cancelScheduledPoll();

    if (this.connectionLogInterval) {
      clearInterval(this.connectionLogInterval);
      this.connectionLogInterval = undefined;
    }
  }

  /**
   * Polls only while someone is subscribed. A new subscriber refreshes a
   * stale cache itself, so nothing is lost by idling.
   */
  private ensurePolling(): void {
    if (!this.isRunning || this.isPolling || this.subscribers.size === 0) {
      return;
    }

    this.isPolling = true;
    this.schedulePoll();
  }

  private schedulePoll(): void {
    this.pollTimeout = setTimeout(async () => {
      this.pollTimeout = undefined;
      await this.checkActivity();

      if (this.isRunning && this.subscribers.size > 0) {
        this.schedulePoll();
      } else {
        this.isPolling = false;
      }
    }, this.pollInterval());
  }

  private pollInterval(): number {
    return this.currentActivity?.is_playing
      ? ACTIVITY_PLAYING_POLL_INTERVAL_MS
      : ACTIVITY_IDLE_POLL_INTERVAL_MS;
  }

  private cancelScheduledPoll(): void {
    // A poll whose check is already in flight stops itself when it finishes.
    if (this.pollTimeout) {
      clearTimeout(this.pollTimeout);
      this.pollTimeout = undefined;
      this.isPolling = false;
    }
  }

  private removeSubscriber(subscriber: ActivitySubscriber): void {
    this.subscribers.delete(subscriber);

    if (this.subscribers.size === 0) {
      this.cancelScheduledPoll();
    }
  }

  private isActivityCacheStale(): boolean {
    return (
      this.lastActivityRefreshAt === 0 ||
      this.now() - this.lastActivityRefreshAt > ACTIVITY_CACHE_MAX_AGE_MS
    );
  }

  private async getAccessToken(): Promise<string> {
    if (this.now() < this.expiresAt - TOKEN_EXPIRY_MARGIN_MS) {
      return this.accessToken;
    }

    if (!this.refreshToken) {
      return '';
    }

    const result = await this.spotify.fetchRefreshToken({
      clientId: this.config.spotifyClientId,
      clientSecret: this.config.spotifyClientSecret,
      refreshToken: this.refreshToken,
    });

    this.accessToken = result.access_token;
    this.expiresAt = this.now() + result.expires_in * 1000;
    this.refreshToken = result.refresh_token ?? this.refreshToken;

    await this.persistRefreshToken();

    return this.accessToken;
  }

  /**
   * Writes the refresh token only when it differs from the stored one.
   * Spotify usually keeps the same token on refresh, so most refreshes need
   * no write.
   */
  private async persistRefreshToken(): Promise<void> {
    if (this.refreshToken === this.storedRefreshToken) {
      return;
    }

    const refreshToken = this.refreshToken;
    await this.storeSettings({ refreshToken });
    this.storedRefreshToken = refreshToken;
  }

  private broadcast(events: ActivityEvent[]): void {
    if (events.length === 0) {
      return;
    }

    for (const subscriber of [...this.subscribers]) {
      try {
        for (const event of events) {
          subscriber(event);
        }
      } catch (error) {
        this.logger.error('Dropping activity subscriber that threw', error);
        this.removeSubscriber(subscriber);
      }
    }
  }
}

function allActivityEvents(activity: Activity): ActivityEvent[] {
  return [
    {
      event: 'track',
      data: JSON.stringify(activity.track),
    },
    {
      event: 'state',
      data: JSON.stringify(activity.is_playing ? 'playing' : 'paused'),
    },
    {
      event: 'progress',
      data: String(activity.progress_ms),
    },
  ];
}

function changedActivityEvents(
  previousActivity: Activity | null,
  currentActivity: Activity | null,
): ActivityEvent[] {
  if (!currentActivity && previousActivity) {
    return [
      { event: 'track', data: 'null' },
      { event: 'state', data: 'null' },
      { event: 'progress', data: 'null' },
    ];
  }

  if (!currentActivity) {
    return [];
  }

  const events: ActivityEvent[] = [];

  if (currentActivity.track.id !== previousActivity?.track.id) {
    events.push({
      event: 'track',
      data: JSON.stringify(currentActivity.track),
    });
  }

  if (currentActivity.is_playing !== previousActivity?.is_playing) {
    events.push({
      event: 'state',
      data: JSON.stringify(currentActivity.is_playing ? 'playing' : 'paused'),
    });
  }

  if (currentActivity.progress_ms !== previousActivity?.progress_ms) {
    events.push({
      event: 'progress',
      data: String(currentActivity.progress_ms),
    });
  }

  return events;
}

function formatActivity(data: unknown, config: AppConfig): Activity | null {
  if (!data) {
    return null;
  }

  const playback = data as any;

  // Ads, and podcast episodes (which this request doesn't ask for), come
  // back without an item.
  if (!playback.item) {
    return null;
  }

  if (!config.exposePausedPlayback && !playback.is_playing) {
    return null;
  }

  if (config.hideExplicit && playback.item.explicit) {
    return null;
  }

  return {
    is_playing: playback.is_playing,
    progress_ms: playback.progress_ms,
    track: {
      id: playback.item.id,
      name: playback.item.name,
      duration_ms: playback.item.duration_ms,
      track_number: playback.item.track_number,
      explicit: playback.item.explicit,
      artists: playback.item.artists.map(
        ({ id, name }: { id: string; name: string }) => ({
          id,
          name,
        }),
      ),
      album: {
        id: playback.item.album.id,
        name: playback.item.album.name,
        images: playback.item.album.images,
        total_tracks: playback.item.album.total_tracks,
      },
    },
  };
}
