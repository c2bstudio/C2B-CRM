import { BadRequestException, NotFoundException, type PipeTransform } from '@nestjs/common';
import { anyUuidParam, type Validator } from '@c2b/schemas';

/** Validates a request body against a shared Zod schema from @c2b/schemas. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(readonly schema: Validator<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        error: {
          code: 'invalid_input',
          message: result.error.issues.map((i) => `${i.path.map(String).join('.') || 'body'}: ${i.message}`).join('; '),
        },
      });
    }
    return result.data;
  }
}

/**
 * Validates an id in the URL path with the shared schema. A malformed id is a
 * 404, the same as an id that does not exist, so probing learns nothing. Any
 * version will do: rows the database makes itself have random ids, not v7 ones.
 */
export class IdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    const result = anyUuidParam.safeParse(value);
    if (!result.success) throw new NotFoundException({ error: { code: 'not_found', message: 'Not found' } });
    return result.data.toLowerCase(); // as the database writes it
  }
}
