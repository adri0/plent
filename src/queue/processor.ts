import { localDate } from '../domain/dates.ts';
import { getMessage, isConfirmPayload, triggerHasMedia, type Message } from '../domain/messages.ts';
import { deleteHouseholdData, forgetPerson } from '../domain/privacy.ts';
import { checkDailyCap } from '../domain/usage.ts';
import { sendBotMessage, toDate, type PipelineDeps } from '../pipeline/deps.ts';
import { runAdminCommand } from '../router/admin.ts';
import {
  isAdminCommandText,
  isDeleteConfirmation,
  parseAdminCommand,
  parseUserCommand,
} from '../router/commands.ts';
import * as texts from '../router/texts.ts';
import type { ConfirmPayload } from '../domain/messages.ts';
import {
  claimTrigger,
  finishTrigger,
  latestBotMessage,
  loadTriggerContext,
  type TriggerContext,
} from './store.ts';

// Processes one stored trigger: claim it, decide the answer (a fixed one from the router, or
// the agent's), store the reply as `pending`, send it, record it, and finish the trigger.

// How long a "reply DELETE to confirm" stays valid.
export const DELETE_CONFIRM_MS = 10 * 60 * 1000;

type Decision =
  | {
      kind: 'reply';
      text: string;
      storedText?: string | undefined;
      payload?: ConfirmPayload | undefined;
      status: 'done' | 'failed';
    }
  | { kind: 'silent' }
  | { kind: 'deleted' }; // the household's data, the trigger included, is gone

export async function processTrigger(deps: PipelineDeps, triggerId: string): Promise<void> {
  const { db } = deps;
  const log = deps.logger.child({ messageId: triggerId });
  const trigger = await claimTrigger(db, triggerId, toDate(deps.now()));
  if (trigger === undefined) return;

  try {
    const context = await loadTriggerContext(db, trigger);
    if (context === undefined) {
      await finishTrigger(db, trigger.id, 'failed');
      return;
    }
    const decision = await decide(deps, trigger, context);
    const quote = context.chat.kind === 'group' ? (trigger.external_id ?? undefined) : undefined;

    switch (decision.kind) {
      case 'silent':
        await finishTrigger(db, trigger.id, 'done');
        return;
      case 'deleted':
        log.info(
          { event: 'household_data_deleted', householdId: context.household.id },
          'data deleted',
        );
        await sendBotMessage(deps, {
          chat: context.chat,
          kind: 'system',
          text: texts.deleted(context.chat.kind),
        });
        return;
      case 'reply':
        await sendBotMessage(deps, {
          chat: context.chat,
          kind: 'reply',
          text: decision.text,
          storedText: decision.storedText,
          payload: decision.payload,
          replyToId: trigger.id,
          quoteExternalId: quote,
        });
        await finishTrigger(db, trigger.id, decision.status);
        return;
    }
  } catch (error) {
    log.error({ err: error }, 'processing a trigger failed');
    await finishTrigger(db, trigger.id, 'failed').catch(() => undefined);
  }
}

async function decide(
  deps: PipelineDeps,
  trigger: Message,
  context: TriggerContext,
): Promise<Decision> {
  const { db } = deps;
  const { household, chat, sender } = context;
  const text = trigger.body ?? '';
  const now = deps.now();

  // The admin's commands, in their DM, whatever the household's state.
  if (sender?.is_admin === true && chat.kind === 'dm' && isAdminCommandText(text)) {
    const reply = await runAdminCommand(db, parseAdminCommand(text), {
      adminId: sender.id,
      now,
      health: deps.health,
    });
    return { kind: 'reply', status: 'done', ...reply };
  }

  // Deactivated, removed or reset since it was queued; or a sender who was forgotten.
  if (household.status !== 'active' || sender === undefined) return { kind: 'silent' };

  if (isDeleteConfirmation(text)) {
    const ask = await deleteAsk(deps, trigger);
    if (ask !== undefined) {
      if (Date.parse(ask.expiresAt) < now.epochMilliseconds) {
        return { kind: 'reply', status: 'done', text: texts.DELETE_EXPIRED };
      }
      await deleteHouseholdData(db, household.id);
      return { kind: 'deleted' };
    }
  }

  switch (parseUserCommand(text)) {
    case 'privacy':
      return { kind: 'reply', status: 'done', text: texts.privacy(chat.kind) };
    case 'delete_data':
      return {
        kind: 'reply',
        status: 'done',
        text: texts.DELETE_ASK,
        payload: {
          confirm: 'delete_data',
          expiresAt: new Date(now.epochMilliseconds + DELETE_CONFIRM_MS).toISOString(),
        },
      };
    case 'forget_me': {
      const result = await forgetPerson(db, sender.id);
      return {
        kind: 'reply',
        status: 'done',
        text: result === 'admin' ? texts.ADMIN_NOT_FORGOTTEN : texts.FORGOTTEN,
      };
    }
    case undefined:
      break;
  }

  if (triggerHasMedia(trigger.payload)) {
    return { kind: 'reply', status: 'done', text: texts.PHOTO_RECEIVED };
  }

  const cap = await checkDailyCap(db, household.id, localDate(household.timezone, now));
  if (cap.reached) {
    deps.logger.warn({ event: 'daily_cap_reached', householdId: household.id }, 'daily cap');
    return { kind: 'reply', status: 'done', text: texts.CAP_REACHED };
  }

  const result = await deps.agent.handle({ household, sender, message: trigger, now });
  return { kind: 'reply', status: result.status === 'ok' ? 'done' : 'failed', text: result.reply };
}

// The "reply DELETE to confirm" message this DELETE answers: the one it quotes, or else the
// bot's latest message in the chat.
async function deleteAsk(
  deps: PipelineDeps,
  trigger: Message,
): Promise<ConfirmPayload | undefined> {
  const quoted =
    trigger.quoted_message_id === null
      ? undefined
      : await getMessage(deps.db, trigger.quoted_message_id);
  const candidate =
    quoted?.direction === 'out' ? quoted : await latestBotMessage(deps.db, trigger.chat_id);
  return isConfirmPayload(candidate?.payload) ? candidate.payload : undefined;
}
