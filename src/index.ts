import { createAgent } from './agent/agent.ts';
import { createModel } from './agent/model.ts';
import { WhatsAppAdapter } from './channels/whatsapp/adapter.ts';
import { loadConfig } from './config.ts';
import { loadDataKey } from './crypto/envelope.ts';
import { kmsKeyWrapper } from './crypto/kms.ts';
import { createDb } from './db/client.ts';
import { migrateToLatest } from './db/migrate.ts';
import { createLogger } from './ops/logger.ts';
import { OutboundSender } from './outbound/sender.ts';
import { Pipeline } from './pipeline/pipeline.ts';

export { BOT_NAME } from './bot.ts';

// The bot: migrate, unwrap the data key, start the pipeline (recovering unfinished work), then
// connect WhatsApp. On SIGTERM or SIGINT: stop taking work, finish what's running, disconnect.
// The advisory lock that keeps a second instance out comes with the cloud setup (Phase 8):
// until then, run one at a time.
export async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  if (config.model === undefined) throw new Error('Set MODEL_PROVIDER and MODEL_ID.');
  if (config.kmsKey === undefined) throw new Error('Set KMS_KEY (plent-infra `auth_state_kek`).');

  const db = createDb(config.databaseUrl);
  await migrateToLatest(db);
  const dataKey = await loadDataKey(db, kmsKeyWrapper(config.kmsKey));

  const startedAt = new Date();
  const adapter = new WhatsAppAdapter({
    db,
    dataKey,
    logger,
    onFatal: () => void shutdown(1),
  });
  const pipeline: Pipeline = new Pipeline({
    db,
    agent: createAgent({ db, model: createModel(config.model, config.gcpProject), logger }),
    sender: new OutboundSender({ adapter, logger }),
    logger,
    now: () => Temporal.Now.instant(),
    health: () =>
      Promise.resolve({ whatsappConnected: adapter.connected, queued: pipeline.queued, startedAt }),
  });

  let stopping = false;
  async function shutdown(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    logger.info({ event: 'shutdown', code }, 'stopping');
    await pipeline.stop();
    await adapter.stop();
    await db.destroy();
    process.exit(code);
  }
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));

  await pipeline.start();
  await adapter.start(pipeline.handlers);
  logger.info({ event: 'started' }, 'plent started');
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
