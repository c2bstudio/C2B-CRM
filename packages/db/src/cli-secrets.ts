import { createDb } from './client.js';
import { noteProviderSecrets, providerSecrets } from './provider-token.js';

// Before a deploy: a new secret counts from before the first server has it, so no STOP signed with it is refused meanwhile.
const url = process.env.WORKER_DATABASE_URL;
if (!url) {
  console.error('WORKER_DATABASE_URL is not set');
  process.exit(1);
}
const { db, pool } = createDb({ url, max: 1, applicationName: 'c2b-secrets' });
try {
  console.log(`Noted ${await noteProviderSecrets(db, providerSecrets())} secrets`);
} finally {
  await pool.end();
}
