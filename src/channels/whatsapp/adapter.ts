import type { GroupMetadata, GroupParticipant, ParticipantAction, WAMessage } from 'baileys';

import type { DataKey } from '../../crypto/envelope.ts';
import type { Db } from '../../db/client.ts';
import type { Logger } from '../../ops/logger.ts';
import type {
  ChatAdapter,
  ChatEvent,
  ChatHandlers,
  ChatRef,
  InboundMessage,
  OutboundMessage,
} from '../types.ts';
import { usePostgresAuthState, type PostgresAuthState } from './auth-state.ts';
import { botIdsFrom, isBot, WHATSAPP_CHANNEL, type BotIds } from './ids.ts';
import { toInbound } from './inbound.ts';
import {
  closeAction,
  createSocket,
  statusCode,
  type SocketFactory,
  type WASocket,
} from './socket.ts';

// WhatsApp through Baileys: one socket, kept connected. Disconnects are retried with exponential
// backoff; a logout (revoked or banned) or another session taking over stops the WhatsApp side
// with a distinct error and no retry, until the number is paired again.

export class NotPairedError extends Error {
  constructor() {
    super('WhatsApp is not paired: run `npm run wa:pair` first');
    this.name = 'NotPairedError';
  }
}

export interface WhatsAppAdapterOptions {
  db: Db;
  dataKey: DataKey;
  logger: Logger;
  socketFactory?: SocketFactory;
  backoff?: { initialMs: number; maxMs: number };
  // How long a disconnect lasts before it is logged as an error (the alert's trigger).
  alertAfterMs?: number;
  // Called once when the session ends for good (logged out or replaced).
  onFatal?: (reason: 'logged-out' | 'replaced') => void;
}

// Inbound messages kept for quoting in replies: a quote needs the original message.
const QUOTE_CACHE_SIZE = 500;
// `groups.upsert` and `group-participants.update` both report the bot being added.
const ADDED_DEDUPE_MS = 5 * 60_000;

export class WhatsAppAdapter implements ChatAdapter {
  readonly channel = WHATSAPP_CHANNEL;
  readonly #options: Required<Omit<WhatsAppAdapterOptions, 'onFatal'>> &
    Pick<WhatsAppAdapterOptions, 'onFatal'>;
  readonly #log: Logger;
  #handlers: ChatHandlers | undefined;
  #auth: PostgresAuthState | undefined;
  #socket: WASocket | undefined;
  #open = false;
  #stopping = false;
  #attempt = 0;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #disconnectedAt: number | undefined;
  #alerted = false;
  #credsSaving: Promise<void> = Promise.resolve();
  readonly #recent = new Map<string, WAMessage>();
  readonly #addedAt = new Map<string, number>();
  #firstOpen: { resolve: () => void; reject: (error: Error) => void } | undefined;

  constructor(options: WhatsAppAdapterOptions) {
    this.#options = {
      socketFactory: createSocket,
      backoff: { initialMs: 1_000, maxMs: 60_000 },
      alertAfterMs: 10 * 60_000,
      ...options,
    };
    this.#log = options.logger.child({ component: 'whatsapp' });
  }

  get connected(): boolean {
    return this.#open;
  }

  get botIds(): BotIds {
    return botIdsFrom(this.#socket?.user ?? this.#auth?.state.creds.me);
  }

  // Resolves once the first connection is open. Fails if the number isn't paired, or if
  // WhatsApp ends the session before it opens.
  async start(handlers: ChatHandlers): Promise<void> {
    this.#handlers = handlers;
    this.#stopping = false;
    this.#auth = await usePostgresAuthState(this.#options.db, this.#options.dataKey);
    if (!this.#auth.existing || this.#auth.state.creds.me === undefined) {
      throw new NotPairedError();
    }
    const opened = new Promise<void>((resolve, reject) => {
      this.#firstOpen = { resolve, reject };
    });
    this.#connect();
    await opened;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#open = false;
    if (socket !== undefined) await socket.end(undefined);
    await this.#credsSaving;
    this.#handlers = undefined;
  }

  async send(message: OutboundMessage): Promise<{ externalId: string }> {
    const socket = this.#requireOpen();
    const quoted =
      message.quoteExternalId === undefined ? undefined : this.#recent.get(message.quoteExternalId);
    if (message.quoteExternalId !== undefined && quoted === undefined) {
      this.#log.warn(
        { quote: message.quoteExternalId },
        'quoted message not cached; sent unquoted',
      );
    }
    const sent = await socket.sendMessage(
      message.chat.externalId,
      { text: message.text },
      quoted === undefined ? {} : { quoted },
    );
    const externalId = sent?.key.id;
    if (externalId === null || externalId === undefined) {
      throw new Error('WhatsApp gave no id for the sent message');
    }
    return { externalId };
  }

  async setTyping(chat: ChatRef, typing: boolean): Promise<void> {
    const socket = this.#requireOpen();
    await socket.sendPresenceUpdate(typing ? 'composing' : 'paused', chat.externalId);
  }

  #requireOpen(): WASocket {
    if (this.#socket === undefined || !this.#open) throw new Error('WhatsApp is not connected');
    return this.#socket;
  }

  #connect(): void {
    const auth = this.#auth;
    if (auth === undefined || this.#stopping) return;
    const socket = this.#options.socketFactory(auth.state, this.#options.logger);
    this.#socket = socket;

    socket.ev.on('creds.update', () => {
      // One write at a time, in order, so an older save can't land after a newer one.
      this.#credsSaving = this.#credsSaving
        .then(() => auth.saveCreds())
        .catch((error: unknown) => {
          this.#log.error({ err: error }, 'saving WhatsApp creds failed');
        });
    });

    socket.ev.on('connection.update', (update) => {
      if (socket !== this.#socket) return; // a replaced socket's late events
      if (update.qr !== undefined) {
        // Only an unpaired session asks for a QR code, and the app never pairs.
        this.#log.error('WhatsApp asked for a QR code: the session is not paired');
        this.#fatal('logged-out', new NotPairedError());
        return;
      }
      if (update.connection === 'open') this.#onOpen();
      if (update.connection === 'close') this.#onClose(update.lastDisconnect?.error);
    });

    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return; // 'append' is our own and synced messages
      for (const message of messages) void this.#onMessage(message);
    });

    socket.ev.on('groups.upsert', (groups: GroupMetadata[]) => {
      for (const group of groups) void this.#onAdded(group.id);
    });

    socket.ev.on('group-participants.update', ({ id, participants, action }) => {
      void this.#onParticipants(id, participants, action);
    });
  }

  #onOpen(): void {
    const downMs = this.#disconnectedAt === undefined ? 0 : Date.now() - this.#disconnectedAt;
    this.#open = true;
    this.#attempt = 0;
    this.#disconnectedAt = undefined;
    this.#alerted = false;
    this.#log.info({ event: 'whatsapp_connected', downMs }, 'WhatsApp connected');
    this.#firstOpen?.resolve();
    this.#firstOpen = undefined;
  }

  #onClose(error: unknown): void {
    this.#open = false;
    const action = closeAction(error, this.#stopping);
    const code = statusCode(error);
    if (action === 'stopped') return;
    if (action === 'logged-out' || action === 'replaced') {
      this.#fatal(action, new Error(`WhatsApp session ended: ${action} (${String(code)})`));
      return;
    }
    this.#disconnectedAt ??= Date.now();
    if (action === 'restart') {
      this.#log.info({ event: 'whatsapp_restart', code }, 'WhatsApp asked for a restart');
      this.#connect();
      return;
    }
    this.#scheduleReconnect(code);
  }

  #scheduleReconnect(code: number | undefined): void {
    const { initialMs, maxMs } = this.#options.backoff;
    const delay = Math.min(maxMs, initialMs * 2 ** this.#attempt);
    // Up to a quarter more, so restarts after a WhatsApp outage don't all come at once.
    const jittered = Math.round(delay * (1 + Math.random() * 0.25));
    this.#attempt++;
    const downMs = Date.now() - (this.#disconnectedAt ?? Date.now());
    if (!this.#alerted && downMs >= this.#options.alertAfterMs) {
      this.#alerted = true;
      this.#log.error(
        { event: 'whatsapp_disconnected_long', downMs, code },
        'WhatsApp has been disconnected for too long',
      );
    }
    this.#log.warn(
      { event: 'whatsapp_disconnected', code, attempt: this.#attempt, retryInMs: jittered },
      'WhatsApp disconnected; reconnecting',
    );
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connect();
    }, jittered);
  }

  #fatal(reason: 'logged-out' | 'replaced', error: Error): void {
    this.#log.error(
      { event: reason === 'logged-out' ? 'whatsapp_logged_out' : 'whatsapp_replaced' },
      reason === 'logged-out'
        ? 'WhatsApp logged out: pair the number again (npm run wa:pair -- --reset)'
        : 'Another WhatsApp session replaced this one; not reconnecting',
    );
    this.#stopping = true;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#open = false;
    void socket?.end(undefined);
    this.#firstOpen?.reject(error);
    this.#firstOpen = undefined;
    this.#options.onFatal?.(reason);
  }

  async #onMessage(raw: WAMessage): Promise<void> {
    let inbound: InboundMessage | undefined;
    try {
      inbound = toInbound(raw, this.botIds);
    } catch (error) {
      this.#log.error({ err: error, id: raw.key.id }, 'could not read a WhatsApp message');
      return;
    }
    if (inbound === undefined || this.#handlers === undefined) return;
    this.#remember(inbound.externalId, raw);
    try {
      await this.#handlers.onMessage(inbound);
    } catch (error) {
      this.#log.error({ err: error, id: inbound.externalId }, 'handling a message failed');
    }
  }

  #remember(id: string, message: WAMessage): void {
    this.#recent.delete(id);
    this.#recent.set(id, message);
    if (this.#recent.size > QUOTE_CACHE_SIZE) {
      const oldest = this.#recent.keys().next().value;
      if (oldest !== undefined) this.#recent.delete(oldest);
    }
  }

  async #onParticipants(
    groupId: string,
    participants: GroupParticipant[],
    action: ParticipantAction,
  ): Promise<void> {
    const bot = this.botIds;
    const includesBot = participants.some(
      (p) => isBot(bot, p.id) || isBot(bot, p.lid) || isBot(bot, p.phoneNumber),
    );
    if (!includesBot) return;
    if (action === 'add') await this.#onAdded(groupId);
    if (action === 'remove') {
      this.#addedAt.delete(groupId);
      await this.#emit({ type: 'removed', chat: groupRef(groupId) });
    }
  }

  async #onAdded(groupId: string): Promise<void> {
    const last = this.#addedAt.get(groupId);
    if (last !== undefined && Date.now() - last < ADDED_DEDUPE_MS) return;
    this.#addedAt.set(groupId, Date.now());
    await this.#emit({ type: 'added', chat: groupRef(groupId) });
  }

  async #emit(event: ChatEvent): Promise<void> {
    if (this.#handlers === undefined) return;
    try {
      await this.#handlers.onChatEvent(event);
    } catch (error) {
      this.#log.error({ err: error, type: event.type }, 'handling a chat event failed');
    }
  }
}

function groupRef(groupId: string): ChatRef {
  return { channel: WHATSAPP_CHANNEL, externalId: groupId, kind: 'group' };
}
