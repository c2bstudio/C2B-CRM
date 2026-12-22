import { assertSafeConnection, type Db } from '@c2b/db';
import { createLogger } from '@c2b/log';
import { createApp } from './app.js';
import { assertMfaKey } from './mfa/key-check.js';
import { DB } from './tokens.js';
import { isLocal, loadConfig } from './config.js';

const config = loadConfig();
const log = createLogger({ service: 'api', level: config.LOG_LEVEL });
const app = await createApp(config, { log });
// Refuse to serve in production with a login that could bypass row-level security.
await assertSafeConnection(app.get<Db>(DB), 'api', { strict: !isLocal(config) });
// And never with an encryption key that cannot open the stored 2FA secrets.
await assertMfaKey(app.get<Db>(DB), config.MFA_ENCRYPTION_KEY, { recordWithUsers: config.MFA_RECORD_KEY });
await app.listen(config.API_PORT, '0.0.0.0');
log.info({ port: config.API_PORT }, 'API listening');
