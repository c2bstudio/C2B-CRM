import { ConflictException, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { catchError, map, type Observable } from 'rxjs';
import type { AuthContext } from '../auth/auth.service.js';
import { scopeOf } from './api-scope.js';

/** What a webhook's secret is for is known only from this answer, so it stays in. */
const KEPT = ['id', 'revision', 'secret'];

/**
 * A key that may change a kind of record but not read it is told only which one it changed: a change of nothing, or an
 * id sent again, would otherwise show it the whole record. Why a change does not fit the record is part of the record too.
 */
export class WriteOnlyInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const scope = scopeOf(ctx.getHandler())?.scope;
    const held = ctx.switchToHttp().getRequest<{ auth?: AuthContext }>().auth?.scopes;
    if (!held || !scope?.endsWith(':write') || held.includes(scope.replace(/write$/, 'read'))) return next.handle();
    return next.handle().pipe(map((body: unknown) => (body && typeof body === 'object' ? Object.fromEntries(Object.entries(body).filter(([name]) => KEPT.includes(name))) : undefined)),
      catchError((err: unknown) => {
        if (!(err instanceof ConflictException)) throw err;
        const { error } = err.getResponse() as { error?: { code?: string } };
        throw new ConflictException({ error: { code: error?.code ?? 'conflict', message: 'This does not fit the record as it is now' } });
      }));
  }
}
