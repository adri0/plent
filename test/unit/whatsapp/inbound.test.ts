import { proto, type WAMessage } from 'baileys';
import { describe, expect, it } from 'vitest';

import { botIdsFrom, dmChatId, identitiesOf, isBot } from '../../../src/channels/whatsapp/ids.ts';
import { cleanText, toInbound } from '../../../src/channels/whatsapp/inbound.ts';

const BOT = botIdsFrom({ id: '48600000009:7@s.whatsapp.net', lid: '99999:7@lid' });
const GROUP = '120363000000000001@g.us';
const ANNA_PN = '48600000001@s.whatsapp.net';
const ANNA_LID = '11111@lid';

function groupMessage(message: proto.IMessage): WAMessage {
  return {
    key: {
      remoteJid: GROUP,
      id: 'MSG1',
      fromMe: false,
      participant: ANNA_LID,
      participantAlt: ANNA_PN,
    },
    message,
    pushName: 'Anna',
    messageTimestamp: 1_764_400_000,
  };
}

describe('bot ids', () => {
  it('drops device suffixes and matches either id', () => {
    expect(BOT).toEqual({ pn: '48600000009@s.whatsapp.net', lid: '99999@lid' });
    expect(isBot(BOT, '48600000009:3@s.whatsapp.net')).toBe(true);
    expect(isBot(BOT, '99999@lid')).toBe(true);
    expect(isBot(BOT, ANNA_PN)).toBe(false);
    expect(isBot(BOT, undefined)).toBe(false);
    expect(botIdsFrom(undefined)).toEqual({});
  });

  it('lists a person once per id and prefers the LID for DMs', () => {
    expect(identitiesOf(ANNA_LID, ANNA_PN, '48600000001:2@s.whatsapp.net', null)).toEqual([
      { externalId: ANNA_LID, idType: 'lid' },
      { externalId: ANNA_PN, idType: 'pn' },
    ]);
    expect(dmChatId(ANNA_PN, ANNA_LID)).toBe(ANNA_LID);
    expect(dmChatId(ANNA_PN, undefined)).toBe(ANNA_PN);
    expect(dmChatId(GROUP)).toBeUndefined();
  });
});

describe('toInbound', () => {
  it('takes a group mention of the bot by LID, with both sender ids', () => {
    const inbound = toInbound(
      groupMessage({
        extendedTextMessage: {
          text: '@99999 K7P-42Q',
          contextInfo: { mentionedJid: ['99999@lid'] },
        },
      }),
      BOT,
    );
    expect(inbound).toEqual({
      chat: { channel: 'whatsapp', externalId: GROUP, kind: 'group' },
      externalId: 'MSG1',
      sender: {
        channel: 'whatsapp',
        identities: [
          { externalId: ANNA_LID, idType: 'lid' },
          { externalId: ANNA_PN, idType: 'pn' },
        ],
        displayName: 'Anna',
      },
      text: 'K7P-42Q',
      mentionsBot: true,
      quotedExternalId: undefined,
      hasMedia: false,
      sentAt: new Date(1_764_400_000_000),
    });
  });

  it('takes a mention by phone JID', () => {
    const inbound = toInbound(
      groupMessage({
        extendedTextMessage: {
          text: '@48600000009 what is due?',
          contextInfo: { mentionedJid: ['48600000009@s.whatsapp.net'] },
        },
      }),
      BOT,
    );
    expect(inbound?.mentionsBot).toBe(true);
    expect(inbound?.text).toBe('what is due?');
  });

  it('takes a reply to a bot message, without a mention', () => {
    const inbound = toInbound(
      groupMessage({
        extendedTextMessage: {
          text: 'did the pothos',
          contextInfo: {
            stanzaId: 'BOT-MSG',
            participant: '99999@lid',
            quotedMessage: { conversation: 'Today: water Pothos' },
          },
        },
      }),
      BOT,
    );
    expect(inbound?.mentionsBot).toBe(false);
    expect(inbound?.quotedExternalId).toBe('BOT-MSG');
  });

  it('drops ordinary group chatter and replies to or mentions of other people', () => {
    expect(toInbound(groupMessage({ conversation: 'dinner at 8?' }), BOT)).toBeUndefined();
    expect(
      toInbound(
        groupMessage({
          extendedTextMessage: {
            text: 'yes',
            contextInfo: { stanzaId: 'X', participant: ANNA_LID },
          },
        }),
        BOT,
      ),
    ).toBeUndefined();
    expect(
      toInbound(
        groupMessage({
          extendedTextMessage: { text: '@22222 hi', contextInfo: { mentionedJid: ['22222@lid'] } },
        }),
        BOT,
      ),
    ).toBeUndefined();
  });

  it('takes every DM, keyed by the LID', () => {
    const inbound = toInbound(
      {
        key: { remoteJid: ANNA_PN, remoteJidAlt: ANNA_LID, id: 'DM1', fromMe: false },
        message: { conversation: 'hello' },
        pushName: 'Anna',
        messageTimestamp: 1_764_400_000,
      },
      BOT,
    );
    expect(inbound?.chat).toEqual({ channel: 'whatsapp', externalId: ANNA_LID, kind: 'dm' });
    expect(inbound?.mentionsBot).toBe(false);
    expect(inbound?.sender.identities.map((i) => i.idType)).toEqual(['pn', 'lid']);
  });

  it('drops own messages, status updates, newsletters, reactions and protocol messages', () => {
    const dm = { remoteJid: ANNA_PN, id: 'X', fromMe: false };
    const message = { conversation: 'hi' };
    expect(toInbound({ key: { ...dm, fromMe: true }, message }, BOT)).toBeUndefined();
    expect(
      toInbound({ key: { ...dm, remoteJid: 'status@broadcast' }, message }, BOT),
    ).toBeUndefined();
    expect(
      toInbound({ key: { ...dm, remoteJid: '123@newsletter' }, message }, BOT),
    ).toBeUndefined();
    expect(
      toInbound({ key: dm, message: { reactionMessage: { text: '👍', key: { id: 'Y' } } } }, BOT),
    ).toBeUndefined();
    expect(
      toInbound(
        {
          key: dm,
          message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE } },
        },
        BOT,
      ),
    ).toBeUndefined();
    expect(toInbound({ key: dm, message: null }, BOT)).toBeUndefined();
  });

  it('flags media and reads captions, also inside ephemeral messages', () => {
    const inbound = toInbound(
      groupMessage({
        ephemeralMessage: {
          message: {
            imageMessage: {
              caption: '@99999 what is this spot?',
              contextInfo: { mentionedJid: ['99999@lid'] },
            },
          },
        },
      }),
      BOT,
    );
    expect(inbound?.hasMedia).toBe(true);
    expect(inbound?.text).toBe('what is this spot?');

    const photoOnly = toInbound(
      { key: { remoteJid: ANNA_PN, id: 'P', fromMe: false }, message: { imageMessage: {} } },
      BOT,
    );
    expect(photoOnly?.hasMedia).toBe(true);
    expect(photoOnly?.text).toBe('');
    expect(photoOnly?.sender.displayName).toBe('48600000001');
  });
});

describe('cleanText', () => {
  it("removes the bot's mention and hides other people's numbers", () => {
    expect(
      cleanText(
        '@48600000009  ask @48600000002 about\n the fern',
        ['48600000009@s.whatsapp.net', '48600000002@s.whatsapp.net'],
        BOT,
      ),
    ).toBe('ask @member about\nthe fern');
  });
});
