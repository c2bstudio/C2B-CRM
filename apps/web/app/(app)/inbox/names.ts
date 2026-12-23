import type { Conversation } from '@c2b/schemas';

export const nameOf = (c: Pick<Conversation, 'name' | 'email'>) => c.name ?? c.email ?? 'Website visitor';
