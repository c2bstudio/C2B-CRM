import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql, type Db } from '@c2b/db';
import { DB } from './tokens.js';

@Controller('health')
export class HealthController {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Used by kamal-proxy and the uptime checker. */
  @Get()
  async check(): Promise<{ status: 'ok' }> {
    try {
      await this.db.execute(sql`select 1`);
      return { status: 'ok' };
    } catch {
      throw new ServiceUnavailableException({ error: { code: 'db_unavailable', message: 'Database unreachable' } });
    }
  }
}
