import { z } from 'zod';

const env = z.object({
  // Required, with no default: a missing value must not silently turn off
  // production protections such as Secure cookies and the login-role check.
  NODE_ENV: z.enum(['development', 'test', 'production']),
  DATABASE_URL: z.string().url(),
  API_PORT: z.coerce.number().int().default(4000),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof env>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = env.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }
  return parsed.data;
}

/** Anything that is not explicitly local development or tests gets production protections. */
export const isLocal = (c: Config): boolean => c.NODE_ENV === 'development' || c.NODE_ENV === 'test';
