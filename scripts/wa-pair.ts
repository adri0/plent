// Pairs the bot's WhatsApp number and stores its session, encrypted, in the database.
//
//   npm run wa:pair                       show a QR code to scan (WhatsApp → Linked devices)
//   npm run wa:pair -- --phone 48600…     pair with an 8-character code instead (digits only)
//   npm run wa:pair -- --reset            drop the stored session first (after a logout)
//
// Needs DATABASE_URL (migrated), KMS_KEY and Application Default Credentials that may use the key.
import { parseArgs } from 'node:util';

import qrcode from 'qrcode-terminal';

import { deleteAuthState, usePostgresAuthState } from '../src/channels/whatsapp/auth-state.ts';
import { botIdsFrom } from '../src/channels/whatsapp/ids.ts';
import { closeAction, createSocket, statusCode } from '../src/channels/whatsapp/socket.ts';
import { loadConfig } from '../src/config.ts';
import { loadDataKey } from '../src/crypto/envelope.ts';
import { kmsKeyWrapper } from '../src/crypto/kms.ts';
import { createDb } from '../src/db/client.ts';
import { createLogger } from '../src/ops/logger.ts';

const { values } = parseArgs({
  options: { phone: { type: 'string' }, reset: { type: 'boolean', default: false } },
});
const phone = values.phone?.replace(/\D/g, '');

const config = loadConfig();
if (config.kmsKey === undefined) {
  console.error('Set KMS_KEY to the auth-state key (plent-infra output `auth_state_kek`).');
  process.exit(1);
}
const logger = createLogger(config.logLevel);
const db = createDb(config.databaseUrl);

try {
  const dataKey = await loadDataKey(db, kmsKeyWrapper(config.kmsKey), { create: true });
  if (values.reset) {
    await deleteAuthState(db);
    console.log('Stored WhatsApp session removed.');
  }
  const auth = await usePostgresAuthState(db, dataKey);
  if (auth.existing && auth.state.creds.me !== undefined) {
    console.error(
      `Already paired as ${auth.state.creds.me.id}. Run with --reset to pair again (this drops the session).`,
    );
    process.exitCode = 1;
  } else {
    await pair(auth);
  }
} finally {
  await db.destroy();
}

async function pair(auth: Awaited<ReturnType<typeof usePostgresAuthState>>): Promise<void> {
  let saving = Promise.resolve();
  let codeRequested = false;

  await new Promise<void>((resolve, reject) => {
    const connect = (): void => {
      const socket = createSocket(auth.state, logger);
      socket.ev.on('creds.update', () => {
        saving = saving.then(() => auth.saveCreds());
      });
      socket.ev.on('connection.update', (update) => {
        if (update.qr !== undefined) {
          if (phone === undefined) {
            console.log(
              'Scan with the bot phone: WhatsApp → Settings → Linked devices → Link a device.',
            );
            qrcode.generate(update.qr, { small: true });
          } else if (!codeRequested) {
            codeRequested = true;
            socket.requestPairingCode(phone).then(
              (code) => {
                console.log(`On the bot phone: Linked devices → Link with phone number → ${code}`);
              },
              (error: unknown) => {
                reject(error instanceof Error ? error : new Error(String(error)));
              },
            );
          }
        }
        if (update.connection === 'open') {
          const ids = botIdsFrom(socket.user ?? auth.state.creds.me);
          console.log(`Paired: ${ids.pn ?? '?'} (LID ${ids.lid ?? 'not given yet'}).`);
          // Give WhatsApp a moment to finish the first key exchange, then close cleanly.
          setTimeout(() => {
            void saving.then(() => socket.end(undefined)).then(resolve, reject);
          }, 5_000);
        }
        if (update.connection === 'close') {
          const error = update.lastDisconnect?.error;
          const action = closeAction(error, false);
          if (action === 'restart') {
            connect(); // normal right after the code is scanned
          } else if (auth.state.creds.me === undefined) {
            reject(new Error(`Pairing failed: connection closed (${String(statusCode(error))})`));
          }
        }
      });
    };
    connect();
  });
  await saving;
  console.log('Session stored. Start the app, or check it with `npm run wa:listen`.');
}
