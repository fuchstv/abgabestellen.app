import fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fastifyStatic from '@fastify/static';
import path from 'path';
import fs from 'fs';
import { Database } from 'better-sqlite3';

import { regionRoutes } from './routes/regions';
import { givingStoreRoutes } from './routes/givingStores';
import { contactLogRoutes } from './routes/contactLog';
import { suggestionRoutes } from './routes/suggestions';
import { maintenanceRoutes } from './routes/maintenance';
import { inviteRoutes } from './routes/invites';
import { feedRoutes } from './routes/feeds';
import { authRoutes } from './routes/auth';
import { webhookRoutes } from './routes/webhooks';
import { teamRoutes } from './routes/team';
import { ensureMigrations } from './db/index';
import { scheduleGcsSync } from './db/gcsSync';

export function buildApp(db: Database, options: { logger?: boolean } = {}): FastifyInstance {
  ensureMigrations(db);

  const app = fastify({
    logger: options.logger ?? false
  });

  app.decorate('db', db);

  // Automatic write-through snapshot sync to Cloud Storage after successful DB mutations
  app.addHook('onResponse', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
      request.url.startsWith('/api/') &&
      reply.statusCode < 400
    ) {
      scheduleGcsSync(db);
    }
  });

  // CORS
  app.register(cors, {
    origin: (origin, cb) => {
      // Allow localhost, abgabestellen.app, foodsharing.de
      cb(null, true);
    },
    credentials: true
  });

  // OpenAPI 3.1 Documentation
  app.register(swagger, {
    openapi: {
      info: {
        title: 'abgabestellen.app API',
        description: 'Multi-region REST API for food drop-off points (1:1 compatible with foodsharing-dev/foodsharing)',
        version: '1.0.0'
      },
      servers: [
        { url: 'https://abgabestellen.app', description: 'Production' },
        { url: 'http://localhost:8080', description: 'Local Development' }
      ]
    }
  });

  app.register(swaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false
    }
  });

  // Healthcheck endpoint for Cloud Run
  app.get('/healthz', async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  // Client runtime configuration
  app.get('/api/config', async () => {
    return {
      googleMapsApiKey: process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || ''
    };
  });

  // Digital Asset Links for Android TWA & Verified App Links (de.foodsharing.abgabestellen)
  const DEFAULT_ANDROID_SHA256 = [
    // Google Play App Signing certificate fingerprint (Play Store / internal / alpha installs)
    'F1:30:A4:80:62:6E:A3:1C:37:19:67:E2:BF:0A:1A:74:FC:68:EA:8D:17:EE:4D:EB:EA:97:B4:5B:FF:7F:F2:5B',
    // Upload certificate fingerprint (local sideloaded release builds)
    'BF:F2:92:F9:FC:0F:1E:EC:C2:CA:D0:D3:6D:F9:A9:27:DD:62:29:7A:9B:ED:A2:17:83:C7:42:05:CD:E1:54:88'
  ];

  app.get('/.well-known/assetlinks.json', async (_request, reply) => {
    const extraFingerprints = (process.env.ANDROID_ASSETLINKS_SHA256 || '')
      .split(/[\s,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(s));

    const fingerprints = Array.from(new Set([...DEFAULT_ANDROID_SHA256, ...extraFingerprints]));

    reply
      .header('Cache-Control', 'public, max-age=300')
      .type('application/json; charset=utf-8');

    return [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'de.foodsharing.abgabestellen',
          sha256_cert_fingerprints: fingerprints
        }
      }
    ];
  });

  // Register API Routes
  app.register(authRoutes, { db });
  app.register(regionRoutes, { db });
  app.register(givingStoreRoutes, { db });
  app.register(contactLogRoutes, { db });
  app.register(suggestionRoutes, { db });
  app.register(maintenanceRoutes, { db });
  app.register(inviteRoutes, { db });
  app.register(teamRoutes, { db });
  app.register(feedRoutes, { db });
  app.register(webhookRoutes, { db });

  // Serve Frontend in Production with No-Cache on Entry/PWA Control Files
  const clientDistPath = path.resolve(process.cwd(), 'dist', 'client');
  if (fs.existsSync(clientDistPath)) {
    app.register(fastifyStatic, {
      root: clientDistPath,
      prefix: '/',
      setHeaders: (res, filePath) => {
        const base = path.basename(filePath);
        if (
          base === 'index.html' ||
          base === 'sw.js' ||
          base === 'manifest.webmanifest' ||
          base === 'offline.html' ||
          /^workbox-.*\.js$/.test(base)
        ) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
          if (base === 'manifest.webmanifest') {
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          }
        } else {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    });

    // SPA fallback to index.html for non-API routes (Always fresh, no browser caching)
    app.setNotFoundHandler((request, reply) => {
      const reqUrl = request.raw.url || '';
      if (
        !reqUrl.startsWith('/api/') &&
        !reqUrl.startsWith('/.well-known/') &&
        reqUrl !== '/sw.js' &&
        reqUrl !== '/manifest.webmanifest'
      ) {
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        reply.header('Pragma', 'no-cache');
        reply.header('Expires', '0');
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({ error: 'Endpoint nicht gefunden' });
    });
  }

  return app;
}
