import type { Conversation } from '@c2b/schemas';

export const nameOf = (c: Pick<Conversation, 'name' | 'email' | 'phone'>) => c.name ?? c.email ?? c.phone ?? 'Website visitor';
