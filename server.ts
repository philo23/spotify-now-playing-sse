import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { SpotifyActivityService } from './activity-service.ts';
import { createClientIpResolver } from './client-ip.ts';
import { loadConfig } from './config.ts';
import { readSettings, storeSettings } from './settings.ts';
import {
  currentlyPlaying,
  fetchAccessToken,
  fetchRefreshToken,
} from './spotify.ts';

const config = loadConfig(process.env);
const settings = await readSettings(config.storedSettingsFile);

const service = new SpotifyActivityService({
  config,
  initialSettings: settings,
  spotify: {
    currentlyPlaying,
    fetchAccessToken,
    fetchRefreshToken,
  },
  storeSettings: (nextSettings) =>
    storeSettings(config.storedSettingsFile, nextSettings),
});

const app = createApp({
  config,
  service,
  clientIpResolver: createClientIpResolver(config.trustProxy),
});

service.start();

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log('Server started on:', info.port);

    const setupSecret = service.getSetupSecret();

    if (setupSecret) {
      const setupUrl = new URL('setup', config.appUrl);
      setupUrl.searchParams.set('secret', setupSecret);
      console.log(
        'Authorise your Spotify account to get started:',
        setupUrl.toString(),
      );
    }
  },
);

const SHUTDOWN_TIMEOUT_MS = 5_000;
let isShuttingDown = false;

// Node ignores SIGTERM when it runs as PID 1 in a container unless it handles
// the signal itself, so without this every stop waits out the grace period
// and ends in a SIGKILL.
function shutdown(signal: NodeJS.Signals): void {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down`);

  service.stop();
  server.close(() => process.exit(0));

  // Activity streams never end on their own, so close() would wait for
  // them indefinitely. Dropping them makes clients reconnect elsewhere.
  if ('closeAllConnections' in server) {
    server.closeAllConnections();
  }

  setTimeout(() => {
    console.error('Timed out waiting for connections to close');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
