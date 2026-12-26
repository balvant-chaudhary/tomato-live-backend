import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { checkDatabaseHealth } from './db/pool.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { dispatchRouter } from './modules/dispatch/dispatch.routes.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { ridersRouter } from './modules/riders/riders.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { trackingRouter } from './modules/tracking/tracking.routes.js';
import { openApiDocument } from './openapi.js';
import { checkRedisHealth } from './redis/client.js';

export function createApp(): express.Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());

  // Mount payment webhook before express.json() so HMAC verification uses exact raw bytes.
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    const [database, redis] = await Promise.all([
      checkDatabaseHealth(),
      checkRedisHealth(),
    ]);

    const degraded = database === 'error' || redis === 'error';

    res.status(degraded ? 503 : 200).json({
      status: degraded ? 'degraded' : 'ok',
      service: 'tomato-live-backend',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      checks: {
        database,
        redis,
      },
    });
  });

  app.use('/api/auth', authRouter);
  // Mount trackingRouter before ordersRouter so GET /api/orders/:id/track accepts ?token=.
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/dispatch', dispatchRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);

  app.get('/docs.json', (_req, res) => {
    res.status(200).json(openApiDocument);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument));

  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'tomato-live-backend',
      status: 'ok',
      docs: '/docs',
      health: '/health',
    });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
