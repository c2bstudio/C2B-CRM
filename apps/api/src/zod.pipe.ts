import { BadRequestException, type PipeTransform } from '@nestjs/common';
import type { Validator } from '@c2b/schemas';

/** Validates a request body against a shared Zod schema from @c2b/schemas. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: Validator<T>) {}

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
