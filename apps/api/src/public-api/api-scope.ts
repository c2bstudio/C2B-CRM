import { SetMetadata } from '@nestjs/common';
import type { ApiScope } from '@c2b/schemas';

const KEY = 'api:scope';
/** A null scope is for every key that works. */
export interface ApiAccess { scope: ApiScope | null; summary: string }

/**
 * Opens a route to API keys that hold the scope, and lists it in the API's
 * documentation. A route without this refuses every key.
 */
export const InApi = (scope: ApiScope | null, summary: string) => SetMetadata<string, ApiAccess>(KEY, { scope, summary });

export const scopeOf = (handler: object): ApiAccess | undefined => Reflect.getMetadata(KEY, handler) as ApiAccess | undefined;
