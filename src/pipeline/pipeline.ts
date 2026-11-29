import type { ChatEvent, ChatHandlers, InboundMessage, SenderRef } from '../channels/types.ts';
import { ensureChat, ensureMember } from '../domain/households.ts';
import { findByExternalId, setStatus, storeTrigger } from '../domain/messages.ts';
import { processTrigger } from '../queue/processor.ts';
import { HouseholdQueue } from '../queue/household-queue.ts';
import { findBotMessage, recoverTriggers } from '../queue/store.ts';
import { AttemptLimiter, handlePending } from '../router/activation.ts';
import { isAdminCommandText } from '../router/commands.ts';
import * as texts from '../router/texts.ts';
import { sendBotMessage, toDate, type PipelineDeps } from './deps.ts';

// From the chat adapter to the queue (design: "Message pipeline"). The database is the queue:
// a trigger is stored before it's processed, so crashes, deploys and disconnects lose nothing,
// and recovery at startup makes sure nothing is answered twice.

// Triggers older than this, e.g. delivered after a long disconnect, are not answered.
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;
export const CONCURRENCY = 3;

export class Pipeline {
  readonly handlers: ChatHandlers;
  readonly #deps: PipelineDeps;
  readonly #queue: HouseholdQueue<string>;
  readonly #limiter = new AttemptLimiter();
  #accepting = false;
  #intake: Promise<void> = Promise.resolve();

  constructor(deps: PipelineDeps, options: { concurrency?: number } = {}) {
    this.#deps = deps;
    this.#queue = new HouseholdQueue(
      (_householdId, triggerId) => processTrigger(deps, triggerId),
      options.concurrency ?? CONCURRENCY,
    );
    // Intake runs one message or event at a time, in arrival order, so a household's
    // triggers are stored and queued in the order they came (an adapter may hand over a batch
    // at once). It's a few quick queries each; the slow part, processing, runs concurrently.
    this.handlers = {
      onMessage: (message) => this.#serially(() => this.#onMessage(message)),
      onChatEvent: (event) => this.#serially(() => this.#onChatEvent(event)),
    };
  }

  // Triggers queued or running in this process.
  get queued(): number {
    return this.#queue.size;
  }

  // Recovers the work a previous process left, queues it, and starts taking new triggers.
  async start(): Promise<void> {
    const staleBefore = new Date(this.#deps.now().epochMilliseconds - STALE_AFTER_MS);
    const recovered = await recoverTriggers(this.#deps.db, staleBefore);
    this.#deps.logger.info(
      {
        event: 'recovery',
        answered: recovered.answered,
        retried: recovered.retried,
        stale: recovered.stale,
        queued: recovered.open.length,
      },
      'recovered unfinished triggers',
    );
    for (const { id, householdId } of recovered.open) this.#queue.push(householdId, id);
    this.#accepting = true;
  }

  // Stops queueing; triggers that still arrive are stored and wait for the next start. Resolves
  // when the queued work and the sends are done.
  async stop(): Promise<void> {
    this.#accepting = false;
    await this.#intake;
    await this.#queue.idle();
    await this.#deps.sender.idle();
  }

  // Resolves when nothing is queued, running or waiting to be sent. For tests.
  async idle(): Promise<void> {
    await this.#intake;
    await this.#queue.idle();
    await this.#deps.sender.idle();
  }

  #serially(fn: () => Promise<void>): Promise<void> {
    const run = this.#intake.then(fn);
    this.#intake = run.catch(() => undefined);
    return run;
  }

  async #onMessage(inbound: InboundMessage): Promise<void> {
    const { db, logger } = this.#deps;
    const { household, chatId, created } = await ensureChat(db, inbound.chat);
    const log = logger.child({ householdId: household.id });
    if (household.status === 'deactivated' || household.status === 'inactive') return;
    const chat = { ...inbound.chat, id: chatId };

    // A group message without a mention counts only as a reply to something the bot sent.
    let quotedId: string | undefined;
    if (inbound.quotedExternalId !== undefined) {
      quotedId = (await findByExternalId(db, chatId, inbound.quotedExternalId))?.id;
    }
    if (inbound.chat.kind === 'group' && !inbound.mentionsBot) {
      const quoted =
        inbound.quotedExternalId === undefined
          ? undefined
          : await findBotMessage(db, chatId, inbound.quotedExternalId);
      if (quoted === undefined) return;
    }

    const adminCommand =
      inbound.chat.kind === 'dm' &&
      isAdminCommandText(inbound.text) &&
      (await isAdmin(this.#deps, inbound.sender));
    if (household.status === 'pending' && !adminCommand) {
      await handlePending(this.#deps, this.#limiter, inbound, { household, chat, created });
      return;
    }

    const sender = await ensureMember(db, household.id, inbound.sender);
    const trigger = await storeTrigger(db, {
      chatId,
      externalId: inbound.externalId,
      senderPersonId: sender.id,
      body: inbound.text,
      quotedMessageId: quotedId,
      payload: inbound.hasMedia ? { hasMedia: true } : undefined,
      createdAt: toDate(this.#deps.now()),
    });
    if (trigger === undefined) return; // seen before

    if (this.#deps.now().epochMilliseconds - inbound.sentAt.getTime() > STALE_AFTER_MS) {
      await setStatus(db, trigger.id, 'skipped_stale');
      log.info({ event: 'trigger_stale', messageId: trigger.id }, 'stale trigger skipped');
      return;
    }
    if (this.#accepting) this.#queue.push(household.id, trigger.id);
  }

  async #onChatEvent(event: ChatEvent): Promise<void> {
    const { db, logger } = this.#deps;
    const { household, chatId } = await ensureChat(db, event.chat);
    const chat = { ...event.chat, id: chatId };
    const log = logger.child({ householdId: household.id });

    if (event.type === 'removed') {
      if (household.status === 'active' || household.status === 'pending') {
        await db
          .updateTable('households')
          .set({ status: 'inactive' })
          .where('id', '=', household.id)
          .execute();
        log.info({ event: 'bot_removed', was: household.status }, 'bot removed from chat');
      }
      return;
    }

    // Added: a new or still pending chat gets the intro; a chat the bot was removed from comes
    // back as it was (its data is kept for 90 days). Deactivated ones stay silent.
    if (household.status === 'pending') {
      await sendBotMessage(this.#deps, { chat, kind: 'system', text: texts.intro(chat.kind) });
    } else if (household.status === 'inactive') {
      const resumed = household.activated_at === null ? 'pending' : 'active';
      await db
        .updateTable('households')
        .set({ status: resumed })
        .where('id', '=', household.id)
        .execute();
      log.info({ event: 'bot_readded', status: resumed }, 'bot added back to chat');
      await sendBotMessage(this.#deps, {
        chat,
        kind: 'system',
        text: resumed === 'active' ? texts.welcomeBack() : texts.intro(chat.kind),
      });
    }
  }
}

// Whether the sender is a known admin, without creating anyone: strangers in pending chats
// aren't stored.
async function isAdmin(deps: PipelineDeps, sender: SenderRef): Promise<boolean> {
  if (sender.identities.length === 0) return false;
  const row = await deps.db
    .selectFrom('identities')
    .innerJoin('people', 'people.id', 'identities.person_id')
    .select('people.is_admin')
    .where('identities.channel', '=', sender.channel)
    .where(
      'identities.external_id',
      'in',
      sender.identities.map((i) => i.externalId),
    )
    .where('people.is_admin', '=', true)
    .executeTakeFirst();
  return row !== undefined;
}
