import {
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  normalizeMessageContent,
  type proto,
  type WAMessage,
} from 'baileys';

import type { InboundMessage } from '../types.ts';
import { dmChatId, identitiesOf, isBot, WHATSAPP_CHANNEL, type BotIds } from './ids.ts';

// Turns a Baileys message into an `InboundMessage` when it is a trigger: any DM, a group message
// that mentions the bot (by phone JID or LID), or one that quotes a message the bot sent.
// Everything else (the bot's own messages, ordinary group chatter, status updates, reactions,
// edits, protocol messages) gives `undefined` and is never stored.

const MEDIA_TYPES = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
  'ptvMessage',
] as const;

// Message types whose `contextInfo` carries mentions and quotes.
const CONTEXT_TYPES = ['extendedTextMessage', ...MEDIA_TYPES] as const;

export function toInbound(message: WAMessage, bot: BotIds): InboundMessage | undefined {
  const { key } = message;
  const remoteJid = key.remoteJid;
  if (key.fromMe === true || remoteJid === null || remoteJid === undefined) return undefined;
  if (isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid)) return undefined;
  if (key.id === null || key.id === undefined) return undefined;

  const content = normalizeMessageContent(message.message);
  if (content === undefined || content.protocolMessage != null) return undefined;

  const text = textOf(content);
  const hasMedia = MEDIA_TYPES.some((type) => content[type] != null);
  if (text === undefined && !hasMedia) return undefined; // reactions, polls, contacts, …

  const context = contextOf(content);
  const mentionsBot = (context?.mentionedJid ?? []).some((jid) => isBot(bot, jid));
  const quotedExternalId = context?.stanzaId ?? undefined;
  const quotesBot = quotedExternalId !== undefined && isBot(bot, context?.participant);

  const group = isJidGroup(remoteJid) === true;
  if (group && !mentionsBot && !quotesBot) return undefined;

  const senderJids = group ? [key.participant, key.participantAlt] : [remoteJid, key.remoteJidAlt];
  const identities = identitiesOf(...senderJids);
  if (identities.length === 0) return undefined;
  const chatId = group ? remoteJid : dmChatId(...senderJids);
  if (chatId === undefined) return undefined;

  return {
    chat: { channel: WHATSAPP_CHANNEL, externalId: chatId, kind: group ? 'group' : 'dm' },
    externalId: key.id,
    sender: {
      channel: WHATSAPP_CHANNEL,
      identities,
      displayName: message.pushName?.trim() || (identities[0]?.externalId.split('@')[0] ?? ''),
    },
    text: cleanText(text ?? '', context?.mentionedJid ?? [], bot),
    mentionsBot,
    quotedExternalId,
    hasMedia,
    sentAt: sentAtOf(message),
  };
}

function textOf(content: proto.IMessage): string | undefined {
  const text =
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption;
  return text === null || text === undefined ? undefined : text;
}

function contextOf(content: proto.IMessage): proto.IContextInfo | undefined {
  for (const type of CONTEXT_TYPES) {
    const context = content[type]?.contextInfo;
    if (context !== null && context !== undefined) return context;
  }
  return undefined;
}

function sentAtOf(message: WAMessage): Date {
  const ts = message.messageTimestamp;
  if (ts === null || ts === undefined) return new Date();
  const seconds = typeof ts === 'number' ? ts : ts.toNumber();
  return new Date(seconds * 1000);
}

// Mentions are written in the text as '@' and the id's user part, a phone number or a LID. The
// bot's own mention is taken out, so the agent and the code check see "K7P-42Q" rather than
// "@48600000001 K7P-42Q"; other people's become "@member", since phone numbers never go to the
// model (design: data inventory).
export function cleanText(text: string, mentioned: readonly string[], bot: BotIds): string {
  let result = text;
  for (const jid of mentioned) {
    const user = jid.split('@')[0]?.split(':')[0];
    if (user === undefined || user === '') continue;
    result = result.replaceAll(`@${user}`, isBot(bot, jid) ? '' : '@member');
  }
  return result
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}
