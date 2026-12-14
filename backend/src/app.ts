import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';

import { corsOrigins, env, isProduction } from './env.js';
import { errorHandler } from './lib/errors.js';
import { applySpanishZodMessages } from './lib/validation.js';
import { authRoutes } from './modules/auth/routes.js';
import { aiRoutes } from './modules/ai/routes.js';
import { conversationRoutes } from './modules/ai/conversations.js';
import { aiNodeRoutes } from './modules/ai/nodes/routes.js';
import { designRoutes } from './modules/designs/routes.js';
import { documentRoutes } from './modules/documents/routes.js';
import { emergencyRoutes } from './modules/documents/emergency-routes.js';
import { layoutRoutes } from './modules/documents/layout-routes.js';
import { exportRoutes } from './modules/exports/routes.js';
import { inboxRoutes } from './modules/inbox/routes.js';
import { menuRoutes } from './modules/menus/routes.js';
import { mobileRoutes } from './modules/mobile/routes.js';
import { tokenRoutes } from './modules/token/routes.js';
import { notificationRoutes } from './modules/notifications/routes.js';
import { numberingRoutes } from './modules/numbering/routes.js';
import { officeRoutes } from './modules/offices/routes.js';
import { realtimeRoutes } from './modules/realtime/routes.js';
import { statsRoutes } from './modules/stats/routes.js';
import { chartRoutes } from './modules/stats/charts.js';
import { systemRoutes } from './modules/system/routes.js';
import { templateRoutes } from './modules/templates/routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  // Los mensajes de validación de Zod llegan al formulario: en español.
  applySpanishZodMessages();

  const app = Fastify({
    logger: isProduction
      ? { level: 'info' }
      : {
          level: 'debug',
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
          },
        },
    // Los documentos con imágenes embebidas pueden pesar varios MB
    bodyLimit: 25 * 1024 * 1024,
    // Solo se confía en el proxy local/interno (Nginx), que además
    // sobrescribe X-Forwarded-For con la IP real del cliente.
    trustProxy: 'loopback, uniquelocal',
  });

  await app.register(cors, {
    origin: (origin, callback) => {
      // Permite herramientas sin Origin (curl, Postman) y los orígenes configurados
      if (!origin || corsOrigins.includes(origin)) return callback(null, true);
      return callback(new Error(`Origen no permitido: ${origin}`), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  await app.register(cookie, {
    secret: env.JWT_REFRESH_SECRET,
    hook: 'onRequest',
  });

  await app.register(rateLimit, {
    // El SPA comparte bucket cuando llega por el proxy de Vite (127.0.0.1):
    // 200/min se agotaba con el sondeo de emergencia y las reconexiones del
    // WebSocket. En producción cada cliente tiene su propia IP.
    max: isProduction ? 600 : 2000,
    timeWindow: '1 minute',
    allowList: [],
  });

  await app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  });

  // El canal de eventos en tiempo real se registra en el ámbito raíz: su
  // hook de ruta es lo que convierte en WebSocket las rutas con la opción
  // `websocket: true`, y debe estar activo antes de declararlas.
  await app.register(websocket);

  app.setErrorHandler(errorHandler);

  app.get('/api/health', async () => ({
    ok: true,
    service: 'sirpefoffice-api',
    version: '0.1.0',
    time: new Date().toISOString(),
  }));

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(menuRoutes, { prefix: '/api/menus' });
  await app.register(aiRoutes, { prefix: '/api' });
  await app.register(aiNodeRoutes, { prefix: '/api' });
  await app.register(conversationRoutes, { prefix: '/api' });
  await app.register(templateRoutes, { prefix: '/api/templates' });
  await app.register(numberingRoutes, { prefix: '/api/numbering' });
  await app.register(designRoutes, { prefix: '/api/designs' });
  await app.register(documentRoutes, { prefix: '/api/documents' });
  await app.register(layoutRoutes, { prefix: '/api' });
  await app.register(exportRoutes, { prefix: '/api/documents' });
  await app.register(inboxRoutes, { prefix: '/api/inbox' });
  await app.register(officeRoutes, { prefix: '/api/offices' });
  await app.register(mobileRoutes, { prefix: '/api' });
  await app.register(tokenRoutes, { prefix: '/api' });
  await app.register(emergencyRoutes, { prefix: '/api' });
  await app.register(statsRoutes, { prefix: '/api/stats' });
  await app.register(chartRoutes, { prefix: '/api/stats' });
  await app.register(notificationRoutes, { prefix: '/api/notifications' });
  await app.register(realtimeRoutes, { prefix: '/api' });
  await app.register(systemRoutes, { prefix: '/api/system' });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: 'NOT_FOUND',
      message: `Ruta no encontrada: ${request.method} ${request.url}`,
    });
  });

  return app;
}
