const DEFAULT_PORT = 3000;
export const STATE_COOKIE_NAME = 'spotify_auth_state';

export interface AppConfig {
  port: number;
  allowStatic: boolean;
  appUrl: string;
  redirectUri: string;
  trustProxy: string | boolean;
  sseAllowOrigins: '*' | readonly string[];
  exposePausedPlayback: boolean;
  hideExplicit: boolean;
  stateCookieSecure: boolean;
  spotifyClientId: string;
  spotifyClientSecret: string;
  storedSettingsFile: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const port = parsePort(env.PORT, DEFAULT_PORT);
  const appUrl = parseUrl(env.PUBLIC_URL, `http://127.0.0.1:${port}/`);
  const stateCookieSecure = parseBoolean(
    env.STATE_COOKIE_SECURE,
    new URL(appUrl).protocol === 'https:',
  );

  return {
    port,
    allowStatic: parseBoolean(env.ALLOW_STATIC, false),
    appUrl,
    redirectUri: new URL('return', appUrl).toString(),
    trustProxy: parseTrustProxy(env.TRUST_PROXY ?? env.EXPRESS_TRUST_PROXY),
    sseAllowOrigins: parseOrigins(env.SSE_ALLOW_ORIGIN),
    exposePausedPlayback: parseBoolean(env.EXPOSE_PAUSED_PLAYBACK, false),
    hideExplicit: parseBoolean(env.HIDE_EXPLICIT, false),
    stateCookieSecure,
    spotifyClientId: requireString('SPOTIFY_CLIENT_ID', env.SPOTIFY_CLIENT_ID),
    spotifyClientSecret: requireString(
      'SPOTIFY_CLIENT_SECRET',
      env.SPOTIFY_CLIENT_SECRET,
    ),
    storedSettingsFile: requireString(
      'STORED_SETTINGS_FILE',
      env.STORED_SETTINGS_FILE,
    ),
  };
}

function requireString(name: string, value: string | undefined): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`Missing required environment variable ${name}`);
  }

  return trimmed;
}

function parseBoolean(
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined) {
    return defaultValue;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  throw new Error(`Invalid boolean value: ${value}`);
}

function parsePort(value: string | undefined, defaultPort: number): number {
  if (!value) {
    return defaultPort;
  }

  const port = Number(value);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${value}`);
  }

  return port;
}

function parseUrl(value: string | undefined, defaultValue: string): string {
  const rawValue = value?.trim() || defaultValue;

  try {
    return new URL(rawValue).toString();
  } catch {
    throw new Error(`Invalid PUBLIC_URL: ${rawValue}`);
  }
}

function parseTrustProxy(value: string | undefined): string | boolean {
  if (value === undefined) {
    return false;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  return value;
}

function parseOrigins(value: string | undefined): AppConfig['sseAllowOrigins'] {
  const rawValue = value?.trim() || '*';

  if (rawValue === '*') {
    return rawValue;
  }

  const origins = new Set<string>();
  for (const entry of rawValue.split(',')) {
    const trimmed = entry.trim();
    const origin = URL.parse(trimmed)?.origin;
    if (!origin || origin === 'null') {
      throw new Error(`Invalid SSE_ALLOW_ORIGIN: ${JSON.stringify(trimmed)}`);
    }
    origins.add(origin);
  }

  return [...origins];
}
