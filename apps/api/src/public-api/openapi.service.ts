import { Injectable, RequestMethod, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { z } from 'zod';
import { API_SCOPES, WEBHOOK_EVENTS } from '@c2b/schemas';
import { API_CALLS_PER_MINUTE } from '../auth/rate-limit.js';
import { ZodPipe } from '../zod.pipe.js';
import { scopeOf, type ApiAccess } from './api-scope.js';

const BODY = 3;
const QUERY = 4;
export type JsonSchema = { properties?: Record<string, object>; required?: string[] } & Record<string, unknown>;

/** A route that keys may call; the path has its ids as {id}. */
export interface ApiRoute extends ApiAccess { method: string; path: string; body?: JsonSchema; query?: JsonSchema }

/** Reads the routes marked @InApi and the very schemas they check with, so the document cannot fall behind the code. */
@Injectable()
export class OpenApiService implements OnApplicationBootstrap {
  document: object = {};
  routes: ApiRoute[] = [];
  constructor(private readonly discovery: DiscoveryService) {}

  onApplicationBootstrap(): void {
    const paths: Record<string, Record<string, object>> = {};
    for (const { metatype } of this.discovery.getControllers()) {
      if (!metatype) continue;
      const base = Reflect.getMetadata(PATH_METADATA, metatype) as string;
      const proto = metatype.prototype as Record<string, object>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const access = name === 'constructor' ? undefined : scopeOf(proto[name]!);
        if (!access) continue;
        const own = Reflect.getMetadata(PATH_METADATA, proto[name]!) as string;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, proto[name]!) as number]!.toLowerCase();
        const path = `/${base}/${own}`.replace(/\/+/g, '/').replace(/\/$/, '').replace(/:(\w+)/g, '{$1}');
        const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, metatype, name) ?? {}) as Record<string, { pipes: unknown[] }>;
        const [body, query] = [schemaOf(args, BODY), schemaOf(args, QUERY)];
        this.routes.push({ ...access, method, path, body, query });
        if (path !== '/v1/mcp') (paths[path] ??= {})[method] // speaks its own protocol, not this one
          = this.operation(access, method, path, body, query);
      }
    }
    this.document = {
      openapi: '3.1.0',
      info: {
        title: 'C2B CRM API', version: '1',
        description: `Send your key as "Authorization: Bearer c2ba_…". A key acts as the person who made it, within its scopes, and may make ${API_CALLS_PER_MINUTE} calls a minute. `
          + 'Money is in paise. A list that takes a cursor answers { items, nextCursor }; pass nextCursor back as cursor for the next page. The others answer the whole list. '
          + 'Where a create takes an id, send your own UUIDv7: sending the same request again then returns the same record, and the same id with something else is refused. '
          + 'A key that may write a kind of record but not read it gets back only the id and, where there is one, the revision.',
      },
      paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
      webhooks: Object.fromEntries(Object.entries(WEBHOOK_EVENTS).map(([event, { label }]) => [event, { post: {
        summary: label, security: [], // the signature stands in for a key
        description: 'Signed as standardwebhooks.com describes: check webhook-signature against webhook-id, webhook-timestamp and the body. For a day after a new secret the header holds a signature for each, with a space between: one that matches is enough. Answer 2xx within 10 seconds. The same webhook-id can arrive twice.',
        requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['id', 'type', 'createdAt', 'data'],
          properties: { id: { type: 'string', format: 'uuid' }, type: { const: event }, createdAt: { type: 'string', format: 'date-time' }, data: { type: 'object' } } } } } },
        responses: { '2XX': { description: 'Received' } },
      } }])),
      components: {
        securitySchemes: { key: { type: 'http', scheme: 'bearer', description: `Scopes: ${API_SCOPES.join(', ')}` } },
        schemas: { Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' } } } } } },
      },
      security: [{ key: [] }],
    };
  }

  private operation({ scope, summary }: ApiAccess, method: string, path: string, body?: JsonSchema, query?: JsonSchema): object {
    const error = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
    return {
      summary, tags: [scope?.split(':')[0] ?? 'key'], description: scope ? `Needs the scope ${scope}.` : 'Any key may call it.',
      parameters: [
        ...[...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } })),
        ...Object.entries(query?.properties ?? {}).map(([name, schema]) => ({ name, in: 'query', required: query?.required?.includes(name) ?? false, schema })),
      ],
      ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
      responses: {
        ...(method === 'delete' ? { 204: { description: 'Deleted' } } : { 200: { description: method === 'post' ? 'Already there, from the same request sent before' : 'Done' } }),
        ...(method === 'post' && { 201: { description: 'Added' } }),
        ...((body || query) && { 400: error('Something in the request is not right') }),
        401: error('No key, or one that does not work'), 403: error('The key lacks the scope, or its person the role'),
        ...(path.includes('{') && { 404: error('Not found') }),
        ...(method !== 'get' && { 409: error('It changed meanwhile, or the id is taken') }),
        429: { ...error('Too many calls'), headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait' } } },
      },
    };
  }
}

function schemaOf(args: Record<string, { pipes: unknown[] }>, kind: number): JsonSchema | undefined {
  const pipe = Object.entries(args).find(([key]) => key.startsWith(`${kind}:`))?.[1].pipes.find((p) => p instanceof ZodPipe);
  if (!pipe) return undefined;
  const { $schema: _, ...schema } = z.toJSONSchema(pipe.schema as unknown as z.ZodType, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  return schema;
}
