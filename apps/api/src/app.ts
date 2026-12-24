import 'reflect-metadata';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Db } from '@c2b/db';
import { createLogger, type Logger } from '@c2b/log';
import { AppModule } from './app.module.js';
import { isLocal, type Config } from './config.js';
import { TRUSTED_PROXIES } from './client-ip.js';
import { SafeErrorFilter } from './error.filter.js';
import { NestJsonLogger, registerRequestLogging, requestId } from './logging.js';
import { WriteOnlyInterceptor } from './public-api/write-only.interceptor.js';

export interface AppOptions {
  /** Tests pass a PGlite database instead of a pool. */
  db?: Db;
  /** Tests pass a logger that writes to a buffer. */
  log?: Logger;
}

export async function createApp(config: Config, { db, log }: AppOptions = {}): Promise<NestFastifyApplication> {
  const logger = log ?? createLogger({ service: 'api', level: config.LOG_LEVEL });
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(config, db),
    new FastifyAdapter({ trustProxy: TRUSTED_PROXIES, bodyLimit: 1_048_576, genReqId: requestId }),
    { logger: new NestJsonLogger(logger) },
  );
  registerRequestLogging(app.getHttpAdapter().getInstance(), logger);
  await app.register(fastifyCookie);
  // JSON API: lock everything down. HSTS only off for local http.
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    hsts: isLocal(config) ? false : { maxAge: 31_536_000, includeSubDomains: true },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });
  app.useGlobalFilters(new SafeErrorFilter(logger));
  app.useGlobalInterceptors(new WriteOnlyInterceptor());
  // The web app may read X-Request-Id to show it next to an error.
  // @fastify/cors allows only GET, HEAD and POST unless told otherwise.
  app.enableCors({ origin: config.WEB_ORIGIN, credentials: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['content-type', 'authorization', 'x-workspace-id', 'x-chat-token'], exposedHeaders: ['x-request-id'] });
  app.enableShutdownHooks();
  return app;
}
