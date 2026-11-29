import { EventEmitter } from 'node:events';

import type { WAMessage } from 'baileys';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotPairedError, WhatsAppAdapter } from '../../../src/channels/whatsapp/adapter.ts';
import {
  deleteAuthState,
  usePostgresAuthState,
} from '../../../src/channels/whatsapp/auth-state.ts';
import type { WASocket } from '../../../src/channels/whatsapp/socket.ts';
import type { ChatEvent, InboundMessage } from '../../../src/channels/types.ts';
import { DataKey } from '../../../src/crypto/envelope.ts';
import { createLogger } from '../../../src/ops/logger.ts';
import { useTestDb } from '../db.ts';

const t = useTestDb();
const dataKey = DataKey.generate();
const GROUP = '120363000000000001@g.us';
const ME = { id: '48600000009:7@s.whatsapp.net', lid: '99999:7@lid', name: 'Ent' };

// Just enough of a Baileys socket: events, sending, presence and end.
class FakeSocket {
  readonly ev = new EventEmitter();
  readonly user = ME;
  readonly sent: { jid: string; text: string; quoted?: WAMessage | undefined }[] = [];
  readonly presence: string[] = [];
  ended = false;

  sendMessage(jid: string, content: { text: string }, options: { quoted?: WAMessage }) {
    this.sent.push({ jid, text: content.text, quoted: options.quoted });
    return Promise.resolve({ key: { id: `OUT${String(this.sent.length)}` } });
  }

  sendPresenceUpdate(type: string, jid: string) {
    this.presence.push(`${type} ${jid}`);
    return Promise.resolve();
  }

  end() {
    this.ended = true;
    return Promise.resolve();
  }

  open() {
    this.ev.emit('connection.update', { connection: 'open' });
  }

  close(statusCode?: number) {
    const error = Object.assign(new Error('closed'), { output: { statusCode } });
    this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error } });
  }
}

const mention = (id: string): WAMessage => ({
  key: { remoteJid: GROUP, id, fromMe: false, participant: '11111@lid' },
  message: {
    extendedTextMessage: { text: '@99999 hi', contextInfo: { mentionedJid: ['99999@lid'] } },
  },
  pushName: 'Anna',
  messageTimestamp: 1_764_400_000,
});

async function pairedSession(): Promise<void> {
  await deleteAuthState(t.db);
  const auth = await usePostgresAuthState(t.db, dataKey);
  Object.assign(auth.state.creds, { me: ME });
  await auth.saveCreds();
}

describe('WhatsAppAdapter', () => {
  let sockets: FakeSocket[];
  let messages: InboundMessage[];
  let events: ChatEvent[];
  let fatal: string[];
  let adapter: WhatsAppAdapter;

  const handlers = {
    onMessage: (m: InboundMessage) => {
      messages.push(m);
      return Promise.resolve();
    },
    onChatEvent: (e: ChatEvent) => {
      events.push(e);
      return Promise.resolve();
    },
  };
  const latest = (): FakeSocket => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error('no socket yet');
    return socket;
  };
  async function started(): Promise<void> {
    const starting = adapter.start(handlers);
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    latest().open();
    await starting;
  }

  beforeEach(async () => {
    await pairedSession();
    sockets = [];
    messages = [];
    events = [];
    fatal = [];
    adapter = new WhatsAppAdapter({
      db: t.db,
      dataKey,
      logger: createLogger('silent'),
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WASocket;
      },
      backoff: { initialMs: 10, maxMs: 40 },
      alertAfterMs: 0,
      onFatal: (reason) => fatal.push(reason),
    });
  });

  afterEach(async () => {
    await adapter.stop();
  });

  it('refuses to start without a paired session', async () => {
    await deleteAuthState(t.db);
    await expect(adapter.start(handlers)).rejects.toThrow(NotPairedError);
    expect(sockets).toHaveLength(0);
  });

  it('delivers triggers only, and knows its ids', async () => {
    await started();
    expect(adapter.connected).toBe(true);
    expect(adapter.botIds).toEqual({ pn: '48600000009@s.whatsapp.net', lid: '99999@lid' });

    const chatter = { ...mention('CHAT'), message: { conversation: 'dinner?' } };
    latest().ev.emit('messages.upsert', { type: 'notify', messages: [chatter, mention('M1')] });
    latest().ev.emit('messages.upsert', { type: 'append', messages: [mention('OLD')] });
    await vi.waitFor(() => {
      expect(messages.map((m) => m.externalId)).toEqual(['M1']);
    });
  });

  it('quotes the cached trigger when sending, and sets typing', async () => {
    await started();
    latest().ev.emit('messages.upsert', { type: 'notify', messages: [mention('M1')] });
    await vi.waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    const chat = { channel: 'whatsapp', externalId: GROUP, kind: 'group' as const };

    await adapter.setTyping(chat, true);
    const { externalId } = await adapter.send({ chat, text: 'Saved.', quoteExternalId: 'M1' });
    await adapter.send({ chat, text: 'Unquoted.', quoteExternalId: 'UNKNOWN' });

    expect(externalId).toBe('OUT1');
    expect(latest().presence).toEqual([`composing ${GROUP}`]);
    expect(latest().sent.map((s) => [s.jid, s.text, s.quoted?.key.id])).toEqual([
      [GROUP, 'Saved.', 'M1'],
      [GROUP, 'Unquoted.', undefined],
    ]);
  });

  it('reconnects with backoff after a drop, and at once on a restart request', async () => {
    await started();
    latest().close(428);
    expect(adapter.connected).toBe(false);
    await expect(
      adapter.send({ chat: { channel: 'whatsapp', externalId: GROUP, kind: 'group' }, text: 'x' }),
    ).rejects.toThrow(/not connected/);
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    latest().close(515);
    expect(sockets).toHaveLength(3);
    latest().open();
    expect(adapter.connected).toBe(true);
    expect(fatal).toEqual([]);
  });

  it('stops for good when logged out', async () => {
    await started();
    latest().close(401);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sockets).toHaveLength(1);
    expect(latest().ended).toBe(true);
    expect(fatal).toEqual(['logged-out']);
    expect(adapter.connected).toBe(false);
  });

  it('fails to start when WhatsApp asks for a QR code', async () => {
    const starting = adapter.start(handlers);
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    latest().ev.emit('connection.update', { qr: 'qr-data' });
    await expect(starting).rejects.toThrow(NotPairedError);
  });

  it('reports the bot being added to and removed from a group, once each', async () => {
    await started();
    latest().ev.emit('groups.upsert', [{ id: GROUP }]);
    latest().ev.emit('group-participants.update', {
      id: GROUP,
      action: 'add',
      participants: [{ id: '99999@lid' }],
    });
    latest().ev.emit('group-participants.update', {
      id: GROUP,
      action: 'remove',
      participants: [{ id: '22222@lid' }],
    });
    latest().ev.emit('group-participants.update', {
      id: GROUP,
      action: 'remove',
      participants: [{ id: '11111@lid', phoneNumber: '48600000009@s.whatsapp.net' }],
    });
    await vi.waitFor(() => {
      expect(events.map((e) => `${e.type} ${e.chat.externalId}`)).toEqual([
        `added ${GROUP}`,
        `removed ${GROUP}`,
      ]);
    });
  });
});
