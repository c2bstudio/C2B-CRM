import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { addDomainInput, hostQuery, removeBrandQuery, saveBrandInput, setDomainInput, type AddDomainInput, type AgencyBrand, type Domain, type HostPage, type HostQuery, type RemoveBrandQuery, type SaveBrandInput, type SetDomainInput, type SiteDomain } from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { limitDomains, limitHosts } from '../auth/rate-limit.js';
import { BrandService } from './brand.service.js';

const uuid = new IdPipe();

@Controller('v1')
@UseGuards(SessionGuard)
export class BrandController {
  constructor(private readonly brand: BrandService) {}

  @Get('brand')
  mine(@Auth() auth: AuthContext): Promise<AgencyBrand> {
    return this.brand.mine(auth);
  }

  @Put('brand')
  save(@Auth() auth: AuthContext, @Body(new ZodPipe(saveBrandInput)) body: SaveBrandInput, @Req() req: FastifyRequest): Promise<AgencyBrand> {
    return this.brand.save(auth, body, requestMeta(req));
  }

  @Delete('brand')
  @HttpCode(204)
  clear(@Auth() auth: AuthContext, @Query(new ZodPipe(removeBrandQuery)) query: RemoveBrandQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.brand.clear(auth, query.expectedRevision, requestMeta(req));
  }

  /** This workspace's own domain, for its landing pages. */
  @Get('domains/site')
  site(@Auth() auth: AuthContext): Promise<SiteDomain> {
    return this.brand.site(auth);
  }

  @Post('domains')
  async add(@Auth() auth: AuthContext, @Body(new ZodPipe(addDomainInput)) body: AddDomainInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Domain> {
    await limitDomains(auth.userId);
    const { domain, created } = await this.brand.add(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return domain;
  }

  @Patch('domains/:id')
  set(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(setDomainInput)) body: SetDomainInput, @Req() req: FastifyRequest): Promise<Domain> {
    return this.brand.set(auth, id, body, requestMeta(req));
  }

  @Post('domains/:id/check')
  @HttpCode(200)
  async check(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<Domain> {
    await limitDomains(auth.userId);
    return this.brand.check(auth, id, requestMeta(req));
  }

  @Delete('domains/:id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.brand.remove(auth, id, requestMeta(req));
  }
}

/** Asked by the web server before it shows a page: names, colours and logos, which every visitor sees anyway. */
@Controller('v1/hosts')
export class HostsController {
  constructor(private readonly brand: BrandService) {}

  @Get('open')
  @Header('cache-control', 'no-store')
  async open(@Query(new ZodPipe(hostQuery)) q: HostQuery, @Req() req: FastifyRequest): Promise<HostPage> {
    await limitHosts(req.ip);
    return this.brand.open(q.host ?? null, q.page ?? null);
  }
}
