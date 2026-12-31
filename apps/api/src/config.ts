import { z } from 'zod';

const DEV_SESSION_SECRET = 'dev-only-session-secret-not-for-production-use';
const DEV_MFA_KEY = Buffer.alloc(32, 7).toString('base64');

const env = z.object({
  // Required, with no default: a missing value must not silently turn off
  // production protections such as Secure cookies and the login-role check.
  NODE_ENV: z.enum(['development', 'test', 'production']),
  DATABASE_URL: z.string().url(),
  API_PORT: z.coerce.number().int().default(4000),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Signs short-lived two-factor sign-in challenges. 32+ characters. */
  SESSION_SECRET: z.string().min(32).optional(),
  /** AES-256 key (32 bytes, base64) that encrypts TOTP secrets at rest. */
  MFA_ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64').optional(),
  /** Confirms, once, that MFA_ENCRYPTION_KEY is the original key when 2FA users exist but no key is recorded. */
  MFA_RECORD_KEY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** Sign-in codes on WhatsApp from our own number: its id at Meta, a lasting token and the approved template. Off when unset. */
  SIGNIN_WHATSAPP_NUMBER_ID: z.string().regex(/^\d{1,30}$/).optional(),
  SIGNIN_WHATSAPP_TOKEN: z.string().min(20).optional(),
  SIGNIN_WHATSAPP_TEMPLATE: z.string().regex(/^[a-z0-9_]{1,512}$/).default('sign_in_code'),
  /** Who email comes from. Email is off when unset; the worker sends it and needs the AWS keys too. */
  EMAIL_FROM: z.string().email().optional(),
  /** The SNS topic SES reports bounces and complaints to. */
  SES_TOPIC_ARN: z.string().regex(/^arn:aws:sns:[a-z0-9-]+:\d{12}:[\w-]+(,arn:aws:sns:[a-z0-9-]+:\d{12}:[\w-]+)?$/).optional(),
  /** The domain Amazon SES takes mail for, and the SNS topic it tells us on. Workspace addresses are off without them. */
  INBOUND_EMAIL_DOMAIN: z.string().toLowerCase().regex(/^[a-z0-9.-]{3,190}$/).optional(),
  SES_INBOUND_TOPIC_ARN: z.string().regex(/^arn:aws:sns:[a-z0-9-]+:\d{12}:[\w-]+$/).optional(),
  /** Where customers point their own domains (a CNAME in our Cloudflare zone). Custom web domains are off when unset; the worker needs the Cloudflare key too. */
  CUSTOM_DOMAIN_TARGET: z.string().toLowerCase().regex(/^[a-z0-9.-]{3,190}$/).optional(),
  /** Cloudflare Turnstile on sign-up and public forms; off when unset. The web build needs its site key too. */
  TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
  /** A Chrome or Chromium program, to make PDFs of proposals and invoices. Off when unset: people print the page instead. */
  CHROMIUM_PATH: z.string().min(1).optional(),
  /** Error tracking; off when unset. */
  SENTRY_DSN: z.string().url().optional(),
});

export type Config = Omit<z.infer<typeof env>, 'SESSION_SECRET' | 'MFA_ENCRYPTION_KEY'> & {
  SESSION_SECRET: string;
  MFA_ENCRYPTION_KEY: string;
};

/** Anything that is not explicitly local development or tests gets production protections. */
export const isLocal = (c: Pick<Config, 'NODE_ENV'>): boolean => c.NODE_ENV === 'development' || c.NODE_ENV === 'test';

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  // `KEY=` in an env file means "not set", so development defaults apply.
  const given = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = env.safeParse(given);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }
  const c = parsed.data;
  if (!c.SIGNIN_WHATSAPP_NUMBER_ID !== !c.SIGNIN_WHATSAPP_TOKEN) throw new Error('Invalid environment: set SIGNIN_WHATSAPP_NUMBER_ID and SIGNIN_WHATSAPP_TOKEN together');
  if (!isLocal(c)) {
    const missing = (['SESSION_SECRET', 'MFA_ENCRYPTION_KEY'] as const).filter((k) => !c[k]);
    if (missing.length) throw new Error(`Invalid environment: ${missing.join(', ')} required in production`);
  }
  return { ...c, SESSION_SECRET: c.SESSION_SECRET ?? DEV_SESSION_SECRET, MFA_ENCRYPTION_KEY: c.MFA_ENCRYPTION_KEY ?? DEV_MFA_KEY };
}
