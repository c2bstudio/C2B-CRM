import { Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Inject, MethodNotAllowedException, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  anyUuidParam, createApiKeyInput, createWebhookInput, listDeliveriesQuery, sendAgainInput, updateWebhookInput,
  type ApiKey, type CreateApiKeyInput, type CreateWebhookInput, type IssuedApiKey, type IssuedWebhook, type KeyAbout, type ListDeliveriesQuery, type SendAgainInput, type UpdateWebhookInput,
  type Webhook, type WebhookDelivery, type WebhookDeliveryPage,
} from '@c2b/schemas';
import type { Config } from '../config.js';
import { CONFIG } from '../tokens.js';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ApiKeysService } from './api-keys.service.js';
import { InApi } from './api-scope.js';
import { McpService } from './mcp.service.js';
import { OpenApiService } from './openapi.service.js';
import { WebhooksService } from './webhooks.service.js';

const uuid = new IdPipe();
/** Deliveries are made in the database, with ids that are not v7. */
const deliveryUuid = new ZodPipe(anyUuidParam);

/** Keys are made and revoked by a person, never by another key. */
@Controller('v1/api-keys')
@UseGuards(SessionGuard)
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService, private readonly webhooks: WebhooksService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<ApiKey[]> {
    return this.keys.list(auth);
  }

  @Post()
  issue(@Auth() auth: AuthContext, @Body(new ZodPipe(createApiKeyInput)) body: CreateApiKeyInput, @Req() req: FastifyRequest): Promise<IssuedApiKey> {
    return this.keys.issue(auth, body, requestMeta(req));
  }

  @Delete(':id')
  async revoke(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<ApiKey> {
    const { key, calls } = await this.keys.revoke(auth, id, requestMeta(req));
    await this.webhooks.callsOver(auth, calls);
    return key;
  }
}

@Controller('v1/key')
@UseGuards(SessionGuard)
export class KeyController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  @InApi(null, 'See what your key works for')
  about(@Auth() auth: AuthContext): Promise<KeyAbout> {
    return this.keys.about(auth);
  }
}

/** For Claude and other assistants that speak the Model Context Protocol. */
@Controller('v1/mcp')
export class McpController {
  constructor(private readonly mcp: McpService, @Inject(CONFIG) private readonly config: Config) {}

  @Post()
  @UseGuards(SessionGuard)
  @Header('cache-control', 'no-store')
  @InApi(null, 'Connect an assistant (Model Context Protocol)')
  async message(@Auth() auth: AuthContext, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<object | undefined> {
    // No web page speaks to this, so a browser on another site has no business here.
    if (req.headers.origin && req.headers.origin !== this.config.WEB_ORIGIN) throw new ForbiddenException({ error: { code: 'bad_origin', message: 'Not from this site' } });
    const { status, body } = await this.mcp.handle(auth, req);
    res.status(status);
    return body;
  }

  /** There is no stream to listen to; older clients ask. */
  @Get()
  @Header('allow', 'POST')
  listen(): never {
    throw new MethodNotAllowedException({ error: { code: 'method_not_allowed', message: 'Send a POST request' } });
  }
}

@Controller('v1/webhooks')
@UseGuards(SessionGuard)
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @InApi('webhooks:read', 'List webhooks')
  @Get()
  list(@Auth() auth: AuthContext): Promise<Webhook[]> {
    return this.webhooks.list(auth);
  }

  @InApi('webhooks:write', 'Add a webhook')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createWebhookInput)) body: CreateWebhookInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<IssuedWebhook> {
    const { webhook, created } = await this.webhooks.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return webhook;
  }

  @InApi('webhooks:write', 'Change a webhook')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateWebhookInput)) body: UpdateWebhookInput, @Req() req: FastifyRequest): Promise<IssuedWebhook> {
    return this.webhooks.update(auth, id, body, requestMeta(req));
  }

  @InApi('webhooks:write', 'Delete a webhook')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.webhooks.remove(auth, id, requestMeta(req));
  }

  @Post(':id/test')
  test(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<WebhookDelivery> {
    return this.webhooks.test(auth, id, requestMeta(req));
  }

  @Get(':id/deliveries')
  deliveries(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(listDeliveriesQuery)) query: ListDeliveriesQuery): Promise<WebhookDeliveryPage> {
    return this.webhooks.deliveries(auth, id, query);
  }

  @Post(':id/deliveries/:deliveryId/again')
  @HttpCode(200)
  again(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('deliveryId', deliveryUuid) deliveryId: string,
    @Body(new ZodPipe(sendAgainInput)) body: SendAgainInput, @Req() req: FastifyRequest): Promise<WebhookDelivery> {
    return this.webhooks.again(auth, id, deliveryId, body.expectedRevision, requestMeta(req));
  }
}

/** The description of the public API, for people and for tools that read OpenAPI. */
@Controller('v1/openapi.json')
export class OpenApiController {
  constructor(private readonly docs: OpenApiService) {}

  @Get()
  @Header('cache-control', 'public, max-age=300')
  read(): object {
    return this.docs.document;
  }
}
