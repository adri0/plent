// Makes you the bot's admin in this database, by your WhatsApp number, so your DM with the bot
// takes admin commands (/code, /households, /deactivate, /usage, /health).
//
//   npm run seed:admin -- --phone 48600000001 [--name Anna]
//
// The number in international format, digits only. Needs DATABASE_URL (migrated).
import { parseArgs } from 'node:util';

import { WHATSAPP_CHANNEL } from '../src/channels/whatsapp/ids.ts';
import { loadConfig } from '../src/config.ts';
import { createDb } from '../src/db/client.ts';
import { seedAdmin } from '../src/domain/admin.ts';

const { values } = parseArgs({
  options: { phone: { type: 'string' }, name: { type: 'string', default: 'Admin' } },
});
const digits = values.phone?.replace(/\D/g, '');
if (digits === undefined || digits.length < 8) {
  console.error('Give your number: npm run seed:admin -- --phone 48600000001');
  process.exit(1);
}

const db = createDb(loadConfig().databaseUrl);
try {
  const person = await seedAdmin(db, {
    channel: WHATSAPP_CHANNEL,
    externalId: `${digits}@s.whatsapp.net`,
    idType: 'pn',
    displayName: values.name,
  });
  console.log(`Admin: ${person.display_name} (${person.id.slice(0, 8)}). DM the bot /help.`);
} finally {
  await db.destroy();
}
