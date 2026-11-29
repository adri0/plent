import { isLidUser, isPnUser, jidDecode, jidNormalizedUser, type Contact } from 'baileys';

import type { Identity } from '../../domain/households.ts';

// WhatsApp ids. A person has a phone JID (`<number>@s.whatsapp.net`, "pn") and a LID
// (`<id>@lid`), and messages carry one or both, depending on the chat's addressing mode. Device
// suffixes (`:12`) are dropped everywhere, so one person is one id of each kind.

export const WHATSAPP_CHANNEL = 'whatsapp';

// The bot's own ids, from the paired creds.
export interface BotIds {
  pn?: string | undefined;
  lid?: string | undefined;
}

export function botIdsFrom(me: Contact | undefined): BotIds {
  if (me === undefined) return {};
  // `me.id` is the phone JID; newer creds also carry `me.lid`.
  return { pn: normalizeUser(me.id), lid: normalizeUser(me.lid) };
}

// The user part with the server, without a device: '4860…:12@s.whatsapp.net' → '4860…@s.whatsapp.net'.
export function normalizeUser(jid: string | null | undefined): string | undefined {
  if (jid === null || jid === undefined || jidDecode(jid) === undefined) return undefined;
  return jidNormalizedUser(jid) || undefined;
}

export function isBot(bot: BotIds, jid: string | null | undefined): boolean {
  const user = normalizeUser(jid);
  return user !== undefined && (user === bot.pn || user === bot.lid);
}

// Every id given for one person, phone JID and LID, without duplicates.
export function identitiesOf(...jids: (string | null | undefined)[]): Identity[] {
  const seen = new Map<string, Identity>();
  for (const jid of jids) {
    const user = normalizeUser(jid);
    if (user === undefined || seen.has(user)) continue;
    if (isLidUser(user)) seen.set(user, { externalId: user, idType: 'lid' });
    else if (isPnUser(user)) seen.set(user, { externalId: user, idType: 'pn' });
  }
  return [...seen.values()];
}

// A DM's chat id: the LID when the message gives one, else the phone JID. WhatsApp moves chats
// to LIDs, so this keeps a DM on one id once its LID is known. A DM first seen with only a phone
// JID and later with a LID would change id: Phase 5's router resolves that through identities.
export function dmChatId(...jids: (string | null | undefined)[]): string | undefined {
  const ids = identitiesOf(...jids);
  return (ids.find((i) => i.idType === 'lid') ?? ids[0])?.externalId;
}
