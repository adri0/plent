import type { ChatRef } from '../channels/types.ts';
import type { Db } from '../db/client.ts';
import type { Household } from '../db/schema.ts';
import type { Person } from '../domain/households.ts';
import type { Message } from '../domain/messages.ts';

// The queue's reads and writes on `messages`. The table is the queue: a trigger is stored
// `received` before anything happens, and moves to `processing`, then `done` or `failed`.

// Takes a `received` trigger for processing. Undefined if it isn't `received` (already taken,
// finished, or deleted meanwhile), so a trigger queued twice runs once.
export async function claimTrigger(
  db: Db,
  messageId: string,
  now: Date,
): Promise<Message | undefined> {
  return db
    .updateTable('messages')
    .set((eb) => ({ status: 'processing', started_at: now, attempts: eb('attempts', '+', 1) }))
    .where('id', '=', messageId)
    .where('direction', '=', 'in')
    .where('status', '=', 'received')
    .returningAll()
    .executeTakeFirst();
}

export interface TriggerContext {
  household: Household;
  chat: ChatRef & { id: string };
  sender: Person | undefined; // undefined once they asked to be forgotten
}

export async function loadTriggerContext(
  db: Db,
  trigger: Message,
): Promise<TriggerContext | undefined> {
  const row = await db
    .selectFrom('chats')
    .innerJoin('households', 'households.id', 'chats.household_id')
    .selectAll('households')
    .select([
      'chats.id as chat_id',
      'chats.channel as chat_channel',
      'chats.external_id as chat_external_id',
      'chats.kind as chat_kind',
    ])
    .where('chats.id', '=', trigger.chat_id)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { chat_id, chat_channel, chat_external_id, chat_kind, ...household } = row;
  const sender =
    trigger.sender_person_id === null
      ? undefined
      : await db
          .selectFrom('people')
          .selectAll()
          .where('id', '=', trigger.sender_person_id)
          .executeTakeFirst();
  return {
    household,
    chat: { id: chat_id, channel: chat_channel, externalId: chat_external_id, kind: chat_kind },
    sender,
  };
}

// A message the bot sent in this chat, by the channel's id: a reply to one is a trigger.
export async function findBotMessage(
  db: Db,
  chatId: string,
  externalId: string,
): Promise<Message | undefined> {
  return db
    .selectFrom('messages')
    .selectAll()
    .where('chat_id', '=', chatId)
    .where('external_id', '=', externalId)
    .where('direction', '=', 'out')
    .executeTakeFirst();
}

// The bot's latest message in the chat, sent or not.
export async function latestBotMessage(db: Db, chatId: string): Promise<Message | undefined> {
  return db
    .selectFrom('messages')
    .selectAll()
    .where('chat_id', '=', chatId)
    .where('direction', '=', 'out')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export async function finishTrigger(
  db: Db,
  messageId: string,
  status: 'done' | 'failed',
): Promise<void> {
  await db.updateTable('messages').set({ status }).where('id', '=', messageId).execute();
}

// Startup recovery, before the queue starts. Only one instance runs (the advisory lock comes
// with the cloud setup), so every `processing` trigger belongs to a process that died.
//
// 1. A trigger with a `pending` reply may have been answered already (the crash came between
//    sending and recording it), so it's marked `done` rather than risk a double reply.
// 2. The other `processing` triggers go back to `received`; their tool calls replay.
// 3. `received` triggers older than the stale cutoff are `skipped_stale`; the rest are returned,
//    oldest first, to queue again.
export async function recoverTriggers(
  db: Db,
  staleBefore: Date,
): Promise<{
  answered: number;
  retried: number;
  stale: number;
  open: { id: string; householdId: string }[];
}> {
  return db.transaction().execute(async (trx) => {
    const answered = await trx
      .updateTable('messages')
      .set({ status: 'done' })
      .where('direction', '=', 'in')
      .where('status', 'in', ['processing', 'received'])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('messages as reply')
            .select('reply.id')
            .whereRef('reply.reply_to_id', '=', 'messages.id')
            .where('reply.status', '=', 'pending'),
        ),
      )
      .executeTakeFirst();
    const retried = await trx
      .updateTable('messages')
      .set({ status: 'received' })
      .where('direction', '=', 'in')
      .where('status', '=', 'processing')
      .executeTakeFirst();
    const stale = await trx
      .updateTable('messages')
      .set({ status: 'skipped_stale' })
      .where('direction', '=', 'in')
      .where('status', '=', 'received')
      .where('created_at', '<', staleBefore)
      .executeTakeFirst();
    const open = await trx
      .selectFrom('messages')
      .innerJoin('chats', 'chats.id', 'messages.chat_id')
      .select(['messages.id as id', 'chats.household_id as householdId'])
      .where('messages.direction', '=', 'in')
      .where('messages.status', '=', 'received')
      .orderBy('messages.created_at')
      .execute();
    return {
      answered: Number(answered.numUpdatedRows),
      retried: Number(retried.numUpdatedRows),
      stale: Number(stale.numUpdatedRows),
      open,
    };
  });
}

// Triggers not finished yet, for /health.
export async function countOpenTriggers(db: Db): Promise<number> {
  const row = await db
    .selectFrom('messages')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('direction', '=', 'in')
    .where('status', 'in', ['received', 'processing'])
    .executeTakeFirstOrThrow();
  return Number(row.count);
}
