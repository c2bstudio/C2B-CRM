import { ConflictException, NotFoundException } from '@nestjs/common';

/** Also the answer for a record of another workspace: that it exists there is nobody's business here. */
export const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
export const conflict = (code: string, message: string) => new ConflictException({ error: { code, message } });
