import { fileURLToPath } from 'node:url';
import type { HttpBindings } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import type {
  ActivityEvent,
  ServiceLogger,
  SpotifyActivityService,
} from './activity-service.ts';
import type { ClientIpResolver } from './client-ip.ts';
import { STATE_COOKIE_NAME, type AppConfig } from './config.ts';
import { authoriseUrl } from './spotify.ts';

export interface CreateAppOptions {
  config: AppConfig;
  service: SpotifyActivityService;
  clientIpResolver: ClientIpResolver;
  streamMaxAgeMs?: number;
  streamPingIntervalMs?: number;
  streamMaxPendingWrites?: number;
  publicDirectory?: string;
  logger?: ServiceLogger;
}

const PUBLIC_DIRECTORY = fileURLToPath(new URL('./public', import.meta.url));
const STREAM_MAX_AGE_MS = 15 * 60 * 1000;
const STREAM_PING_INTERVAL_MS = 30 * 1000;
// Writes only stay pending once the socket and kernel buffers are full, so a
// backlog this deep means the client has stopped reading.
const STREAM_MAX_PENDING_WRITES = 25;

export function createApp({
  config,
  service,
  clientIpResolver,
  streamMaxAgeMs = STREAM_MAX_AGE_MS,
  streamPingIntervalMs = STREAM_PING_INTERVAL_MS,
  streamMaxPendingWrites = STREAM_MAX_PENDING_WRITES,
  publicDirectory = PUBLIC_DIRECTORY,
  logger = console,
}: CreateAppOptions) {
  const app = new Hono<{ Bindings: HttpBindings }>();
  let lastStreamConnectionId = 0;

  app.get('/setup', (context) => {
    const secret = context.req.query('secret');

    if (!service.getSetupSecret() || secret !== service.getSetupSecret()) {
      return context.html('Not found', 404);
    }

    const state = service.createOAuthState();
    setCookie(context, STATE_COOKIE_NAME, state, {
      httpOnly: true,
      secure: config.stateCookieSecure,
      sameSite: 'Lax',
      path: '/',
    });

    return context.redirect(
      authoriseUrl({
        clientId: config.spotifyClientId,
        state,
        redirectUri: config.redirectUri,
      }),
    );
  });

  app.get('/return', async (context) => {
    if (!service.getSetupSecret()) {
      return context.html('Not found', 404);
    }

    const expectedState = getCookie(context, STATE_COOKIE_NAME);
    const actualState = context.req.query('state');

    deleteCookie(context, STATE_COOKIE_NAME, { path: '/' });

    if (!expectedState || !actualState || expectedState !== actualState) {
      return context.html('State mismatch', 400);
    }

    const code = context.req.query('code');

    if (!code) {
      return context.html('Missing code', 400);
    }

    try {
      await service.completeAuthorisation(code);
    } catch {
      return context.html('Failed to fetch access token', 400);
    }

    await service.checkActivity();

    return context.html(
      'Authorisation successful! You can close this window now.',
    );
  });

  app.get('/status', (context) => context.json(service.getStatus()));

  app.get('/raw', (context) => context.json(service.getStreamedActivity()));

  app.get('/activity', (context) => {
    const accept = context.req.header('Accept');

    if (!accept || !accept.includes('text/event-stream')) {
      return context.html('Invalid Accept header', 400);
    }

    const origin = context.req.header('Origin');
    const allowedOrigins = config.sseAllowOrigins;

    if (allowedOrigins === '*') {
      context.header('Access-Control-Allow-Origin', '*');
    } else {
      context.header('Vary', 'Origin', { append: true });

      if (origin && !allowedOrigins.includes(origin)) {
        return context.html('Invalid Origin', 403);
      }

      const allowedOrigin =
        origin || (allowedOrigins.length === 1 ? allowedOrigins[0] : undefined);
      if (allowedOrigin) {
        context.header('Access-Control-Allow-Origin', allowedOrigin);
      }
    }

    context.header('Cache-Control', 'no-cache');
    context.header('Connection', 'keep-alive');

    const streamConnectionId = lastStreamConnectionId++;
    const incomingRequest = context.env?.incoming;
    const clientIp = incomingRequest
      ? clientIpResolver(incomingRequest)
      : undefined;

    logger.log(
      'Activity stream started for',
      streamConnectionId,
      'from',
      clientIp,
    );

    return streamSSE(context, async (stream) => {
      let closeStream: () => void = () => {};
      const streamClosed = new Promise<void>((resolve) => {
        let closed = false;

        closeStream = () => {
          if (!closed) {
            closed = true;
            resolve();
          }
        };
      });

      const abortController = new AbortController();
      stream.onAbort(() => {
        abortController.abort();
        closeStream();
      });

      let pendingWrites = 0;

      // A graceful close waits for queued writes to be read, which a stalled
      // client never does, so tear the connection down instead.
      const destroyStream = () => {
        context.env?.outgoing?.destroy();
        stream.abort();
        closeStream();
      };

      // Queues the write without waiting for the client, so one slow reader
      // can't hold up anyone else. Writes are queued in call order.
      const send = (chunk: string) => {
        if (stream.aborted) {
          return;
        }

        if (pendingWrites >= streamMaxPendingWrites) {
          logger.log(
            'Activity stream not keeping up, closing',
            streamConnectionId,
          );
          destroyStream();
          return;
        }

        pendingWrites += 1;
        // StreamingApi.write never rejects; it swallows write errors.
        void stream.write(chunk).then(() => {
          pendingWrites -= 1;
        });
      };

      // Refreshes a stale cache first and sends the snapshot before any
      // later changes.
      const subscription = await service.subscribe(
        (event) => send(formatSSE(event)),
        { signal: abortController.signal },
      );

      // The client left while a stale cache was being refreshed.
      if (stream.aborted) {
        logger.log('Activity stream closed for', streamConnectionId);
        return;
      }

      const maxAgeTimeout = setTimeout(() => {
        logger.log('Activity stream timeout for', streamConnectionId);
        closeStream();
      }, streamMaxAgeMs);

      const pingTimer = setInterval(() => {
        send(': \n\n');
      }, streamPingIntervalMs);

      try {
        await streamClosed;
      } finally {
        clearTimeout(maxAgeTimeout);
        clearInterval(pingTimer);
        subscription.unsubscribe();

        if (pendingWrites > 0) {
          destroyStream();
        }

        logger.log('Activity stream closed for', streamConnectionId);
      }
    });
  });

  // Registered last so only requests no route handled reach it: it checks
  // the filesystem synchronously for every request it sees.
  if (config.allowStatic) {
    app.use('*', serveStatic({ root: publicDirectory }));
  }

  return app;
}

// Event names are fixed and data is JSON, which never contains raw newlines,
// so the message needs no escaping or line splitting.
function formatSSE({ event, data }: ActivityEvent): string {
  return `event: ${event}\ndata: ${data}\n\n`;
}
