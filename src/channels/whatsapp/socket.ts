import makeWASocket, {
  Browsers,
  proto,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  type AuthenticationState,
  type WASocket,
} from 'baileys';

import type { Logger } from '../../ops/logger.ts';

type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;

export type { WASocket };

export type SocketFactory = (auth: AuthenticationState, logger: Logger) => WASocket;

// Baileys logs a lot below `warn`, some of it with message content, so only warnings and errors
// get through, in our logger's format (with its redaction).
export function baileysLogger(logger: Logger): BaileysLogger {
  const child = logger.child({ component: 'baileys' });
  child.level = logger.levelVal <= 30 ? 'warn' : logger.level;
  return child;
}

// History syncs the bot accepts: the ones that carry LID ↔ phone mappings and names, which Baileys
// needs (with no sync at all it warns of unstable sessions). Message history (recent, full, on
// demand) and status updates are refused. Whatever messages a sync carries go to Baileys'
// `messaging-history.set` event, which the adapter doesn't listen to: the bot only answers new
// messages, and old chats are none of its business.
const ACCEPTED_HISTORY_SYNCS: ReadonlySet<proto.Message.HistorySyncType> = new Set([
  proto.Message.HistorySyncType.INITIAL_BOOTSTRAP,
  proto.Message.HistorySyncType.PUSH_NAME,
  proto.Message.HistorySyncType.NON_BLOCKING_DATA,
]);

export function shouldSyncHistory({ syncType }: proto.Message.IHistorySyncNotification): boolean {
  return syncType !== null && syncType !== undefined && ACCEPTED_HISTORY_SYNCS.has(syncType);
}

// The one Baileys socket configuration, for the app and the pairing script. Not "online" on
// connect, so the phone keeps getting notifications.
export const createSocket: SocketFactory = (auth, logger) => {
  const log = baileysLogger(logger);
  return makeWASocket({
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, log) },
    logger: log,
    browser: Browsers.ubuntu('Ent'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: shouldSyncHistory,
    generateHighQualityLinkPreview: false,
  });
};

// How a closed connection should be handled.
export type CloseAction =
  | 'stopped' // we closed it
  | 'logged-out' // revoked or banned: wait for re-pairing
  | 'replaced' // another session took over: don't fight it
  | 'restart' // WhatsApp asks for a new connection now (normal right after pairing)
  | 'reconnect'; // anything else: retry with backoff

export function closeAction(error: unknown, stopping: boolean): CloseAction {
  if (stopping) return 'stopped';
  const code = statusCode(error);
  if (code === DisconnectReason.loggedOut) return 'logged-out';
  if (code === DisconnectReason.connectionReplaced) return 'replaced';
  if (code === DisconnectReason.restartRequired) return 'restart';
  return 'reconnect';
}

// Baileys closes with a Boom error whose `output.statusCode` is the reason.
export function statusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('output' in error)) return undefined;
  const output = (error as { output?: { statusCode?: unknown } }).output;
  return typeof output?.statusCode === 'number' ? output.statusCode : undefined;
}
