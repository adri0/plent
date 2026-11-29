// Connects the paired WhatsApp number and prints every trigger it sees: DMs, mentions of the
// bot and replies to its messages. Ordinary group messages print nothing. Ctrl-C stops it.
//
//   npm run wa:listen                 ids, chat and trigger kind
//   npm run wa:listen -- --text       the message text too (on this terminal only)
//   npm run wa:listen -- --echo       also answer each trigger, quoting it, after "typing…"
//
// Needs DATABASE_URL, KMS_KEY and Application Default Credentials, and a paired number
// (`npm run wa:pair`). Nothing is stored apart from the session.
import { parseArgs } from 'node:util';

import { WhatsAppAdapter } from '../src/channels/whatsapp/adapter.ts';
import { loadConfig } from '../src/config.ts';
import { loadDataKey } from '../src/crypto/envelope.ts';
import { kmsKeyWrapper } from '../src/crypto/kms.ts';
import { createDb } from '../src/db/client.ts';
import { createLogger } from '../src/ops/logger.ts';

const { values } = parseArgs({
  options: {
    text: { type: 'boolean', default: false },
    echo: { type: 'boolean', default: false },
  },
});

const config = loadConfig();
if (config.kmsKey === undefined) {
  console.error('Set KMS_KEY to the auth-state key (plent-infra output `auth_state_kek`).');
  process.exit(1);
}
const logger = createLogger(config.logLevel);
const db = createDb(config.databaseUrl);
const dataKey = await loadDataKey(db, kmsKeyWrapper(config.kmsKey));

const adapter = new WhatsAppAdapter({
  db,
  dataKey,
  logger,
  onFatal: (reason) => {
    console.error(`WhatsApp session ended (${reason}).`);
    void shutdown(1);
  },
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

await adapter.start({
  async onMessage(message) {
    const kind = message.chat.kind === 'dm' ? 'DM' : message.mentionsBot ? 'mention' : 'reply';
    const who = message.sender.identities.map((i) => i.externalId).join(' / ');
    console.log(
      `${message.sentAt.toISOString()} ${kind} in ${message.chat.externalId} from ${message.sender.displayName} (${who})` +
        (message.quotedExternalId === undefined ? '' : `, quoting ${message.quotedExternalId}`) +
        (message.hasMedia ? ', with media' : ''),
    );
    if (values.text) console.log(`  ${JSON.stringify(message.text)}`);
    if (values.echo) {
      await adapter.setTyping(message.chat, true);
      await sleep(1_500);
      await adapter.setTyping(message.chat, false);
      const { externalId } = await adapter.send({
        chat: message.chat,
        text: `Heard you (${kind}).`,
        quoteExternalId: message.chat.kind === 'group' ? message.externalId : undefined,
      });
      console.log(`  answered: ${externalId}`);
    }
  },
  onChatEvent(event) {
    console.log(`${new Date().toISOString()} bot ${event.type} ${event.chat.externalId}`);
    return Promise.resolve();
  },
});

const ids = adapter.botIds;
console.log(`Connected as ${ids.pn ?? '?'} (LID ${ids.lid ?? '?'}). Waiting for triggers…`);

let shuttingDown = false;
async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await adapter.stop();
  await db.destroy();
  process.exit(code);
}
process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
