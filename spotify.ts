export function authoriseUrl({
  clientId,
  state,
  redirectUri,
}: {
  clientId: string;
  state: string;
  redirectUri: string;
}): string {
  const url = new URL('https://accounts.spotify.com/authorize');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set(
    'scope',
    ['user-read-playback-state', 'user-read-currently-playing'].join(' '),
  );
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);

  return url.toString();
}

// Bounds each request, including reading its body, so a stalled connection
// can't hold up polling until the platform's much longer default timeout.
const REQUEST_TIMEOUT_MS = 10_000;

export class SpotifyApiError extends Error {
  readonly status: number;
  /** From the Retry-After header, sent with 429 responses. */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = 'SpotifyApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function apiError(
  message: string,
  res: Response,
): Promise<SpotifyApiError> {
  return new SpotifyApiError(
    `${message} status=${res.status} ${await res.text()}`,
    res.status,
    parseRetryAfter(res.headers.get('Retry-After')),
  );
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

export interface AccessTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token: string;
}

export interface RefreshTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

export async function fetchAccessToken({
  clientId,
  clientSecret,
  code,
  redirectUri,
}: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}): Promise<AccessTokenResponse> {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: basicAuth(clientId, clientSecret),
    },
    body: new URLSearchParams({
      code: code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });

  if (res.status != 200) {
    throw await apiError('Failed to generate OAuth token', res);
  }

  return (await res.json()) as AccessTokenResponse;
}

export async function fetchRefreshToken({
  clientId,
  clientSecret,
  refreshToken,
}: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<RefreshTokenResponse> {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: basicAuth(clientId, clientSecret),
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });

  if (res.status != 200) {
    throw await apiError('Failed to refresh OAuth token', res);
  }

  return (await res.json()) as RefreshTokenResponse;
}

export async function currentlyPlaying({
  accessToken,
}: {
  accessToken: string;
}): Promise<any> {
  const res = await fetch(
    'https://api.spotify.com/v1/me/player/currently-playing?market=GB',
    {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (res.status == 200) {
    return await res.json();
  } else if (res.status == 204) {
    return null;
  }

  throw await apiError('Failed to fetch currently playing track data', res);
}

function basicAuth(username: string, password: string) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}
