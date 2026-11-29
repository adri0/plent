import type { InboundMessage } from '../channels/types.ts';
import type { Household } from '../db/schema.ts';
import { extractCode, redeemCode } from '../domain/activation.ts';
import { ensureMember } from '../domain/households.ts';
import { timeZoneForPhone } from '../domain/phone-zones.ts';
import { sendBotMessage, toDate, type PipelineDeps } from '../pipeline/deps.ts';
import * as texts from './texts.ts';

// A pending chat ignores everything except a valid code, and stores none of it. Wrong codes are
// limited to 5 per chat per hour, in memory: a restart resets the count, which is fine here.

export const MAX_WRONG_CODES = 5;
const WINDOW_MS = 60 * 60 * 1000;

export class AttemptLimiter {
  readonly #wrong = new Map<string, number[]>();

  readonly max: number;
  readonly windowMs: number;

  constructor(max = MAX_WRONG_CODES, windowMs = WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
  }

  // Wrong attempts left for the chat in the current window.
  left(chatId: string, now: number): number {
    return this.max - this.#recent(chatId, now).length;
  }

  recordWrong(chatId: string, now: number): number {
    const recent = this.#recent(chatId, now);
    recent.push(now);
    this.#wrong.set(chatId, recent);
    return this.max - recent.length;
  }

  #recent(chatId: string, now: number): number[] {
    const recent = (this.#wrong.get(chatId) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length === 0) this.#wrong.delete(chatId);
    else this.#wrong.set(chatId, recent);
    return recent;
  }
}

export interface PendingChat {
  household: Household;
  chat: InboundMessage['chat'] & { id: string };
  created: boolean; // first time the bot sees this chat
}

export async function handlePending(
  deps: PipelineDeps,
  limiter: AttemptLimiter,
  inbound: InboundMessage,
  pending: PendingChat,
): Promise<void> {
  const { db, logger } = deps;
  const log = logger.child({ householdId: pending.household.id });
  const now = deps.now();
  const code = extractCode(inbound.text);

  if (code === null) {
    // A first message with no code (in a DM, or a group the bot joined unnoticed) gets the
    // intro; after that, silence.
    if (pending.created) {
      await sendBotMessage(deps, {
        chat: pending.chat,
        kind: 'system',
        text: texts.intro(pending.chat.kind),
      });
    }
    return;
  }

  if (limiter.left(pending.chat.id, now.epochMilliseconds) <= 0) {
    log.info({ event: 'activation_limited' }, 'code attempt ignored: too many wrong codes');
    return;
  }

  const result = await redeemCode(db, pending.household.id, code, toDate(now));
  if (!result.ok) {
    const left = limiter.recordWrong(pending.chat.id, now.epochMilliseconds);
    log.info({ event: 'activation_failed', reason: result.reason, left }, 'wrong activation code');
    await sendBotMessage(deps, {
      chat: pending.chat,
      kind: 'system',
      text: left <= 0 ? texts.CODE_ATTEMPTS_USED : texts.WRONG_CODE,
      quoteExternalId: pending.chat.kind === 'group' ? inbound.externalId : undefined,
    });
    return;
  }

  const phone = inbound.sender.identities.find((i) => i.idType === 'pn')?.externalId;
  const household = await db
    .updateTable('households')
    .set({ timezone: timeZoneForPhone(phone) })
    .where('id', '=', pending.household.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await ensureMember(db, household.id, inbound.sender);
  log.info({ event: 'activated', timezone: household.timezone }, 'household activated');
  await sendBotMessage(deps, {
    chat: pending.chat,
    kind: 'system',
    text: texts.activated(pending.chat.kind, {
      timezone: household.timezone,
      reminderTime: household.reminder_time,
    }),
  });
}
