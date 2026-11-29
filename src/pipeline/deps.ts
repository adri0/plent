import type { Agent } from '../agent/agent.ts';
import type { ChatRef } from '../channels/types.ts';
import type { Db } from '../db/client.ts';
import { markSent, setStatus, storeOutbound, type NewOutbound } from '../domain/messages.ts';
import type { Logger } from '../ops/logger.ts';
import type { OutboundSender } from '../outbound/sender.ts';
import type { Health } from '../router/admin.ts';

// What the pipeline's parts share.
export interface PipelineDeps {
  db: Db;
  agent: Agent;
  sender: OutboundSender;
  logger: Logger;
  now: () => Temporal.Instant;
  health: () => Promise<Health>;
}

export function toDate(instant: Temporal.Instant): Date {
  return new Date(instant.epochMilliseconds);
}

export interface BotMessage extends Omit<NewOutbound, 'body' | 'chatId'> {
  chat: ChatRef & { id: string };
  text: string;
  storedText?: string | undefined; // stored in place of `text`, when it mustn't be
  quoteExternalId?: string | undefined;
}

// Stores a bot message as `pending`, sends it, and records the channel's id. A crash between
// sending and recording leaves it `pending`, which recovery reads as "maybe sent". If sending
// fails for good it's marked `failed` and the error is thrown.
export async function sendBotMessage(deps: PipelineDeps, message: BotMessage): Promise<string> {
  const stored = await storeOutbound(deps.db, {
    chatId: message.chat.id,
    kind: message.kind,
    body: message.storedText ?? message.text,
    payload: message.payload,
    replyToId: message.replyToId,
    createdAt: toDate(deps.now()),
  });
  let externalId: string;
  try {
    ({ externalId } = await deps.sender.send({
      chat: message.chat,
      text: message.text,
      quoteExternalId: message.quoteExternalId,
    }));
  } catch (error) {
    await setStatus(deps.db, stored.id, 'failed');
    throw error;
  }
  await markSent(deps.db, stored.id, externalId);
  return stored.id;
}
