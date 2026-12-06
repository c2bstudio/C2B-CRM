import { Module, type DynamicModule } from '@nestjs/common';
import { createDb, type Db } from '@c2b/db';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { SessionGuard } from './auth/session.guard.js';
import type { Config } from './config.js';
import { HealthController } from './health.controller.js';
import { CONFIG, DB } from './tokens.js';

@Module({})
export class AppModule {
  /** `db` lets tests pass an in-process PGlite database instead of a pool. */
  static register(config: Config, db?: Db): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, AuthController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: DB, useValue: db ?? createDb({ url: config.DATABASE_URL, applicationName: 'c2b-api' }).db },
        AuthService,
        SessionGuard,
      ],
    };
  }
}
