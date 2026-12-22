import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { reportQuery, type HomeNumbers, type ReportQuery, type Reports } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { ReportsService } from './reports.service.js';

@Controller('v1/reports')
@UseGuards(SessionGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('home')
  home(@Auth() auth: AuthContext): Promise<HomeNumbers> {
    return this.reports.home(auth);
  }

  @Get()
  get(@Auth() auth: AuthContext, @Query(new ZodPipe(reportQuery)) query: ReportQuery): Promise<Reports> {
    return this.reports.reports(auth, query);
  }
}
