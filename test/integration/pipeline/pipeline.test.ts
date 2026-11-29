import { describe, expect, it } from 'vitest';

import { createCode } from '../../../src/domain/activation.ts';
import * as texts from '../../../src/router/texts.ts';
import { useTestDb } from '../db.ts';
import { activeGroup, dm, group, harness, makeAdmin, person } from './harness.ts';

const t = useTestDb();
const anna = person('Anna', '48600000001');
const tom = person('Tom', '351910000002');

async function householdOf(chatExternalId: string) {
  return t.db
    .selectFrom('chats')
    .innerJoin('households', 'households.id', 'chats.household_id')
    .selectAll('households')
    .select('chats.id as chat_id')
    .where('chats.external_id', '=', chatExternalId)
    .executeTakeFirstOrThrow();
}

async function messagesIn(chatId: string) {
  return t.db
    .selectFrom('messages')
    .selectAll()
    .where('chat_id', '=', chatId)
    .orderBy('created_at')
    .execute();
}

describe('activation', () => {
  it('introduces itself, ignores everything but a valid code, and activates', async () => {
    const h = await harness(t.db);
    const chat = group('act1');
    await h.event('added', chat);
    expect(h.texts()).toEqual([texts.intro('group')]);

    await h.deliver({ chat, sender: anna, text: 'hello there' });
    await h.deliver({ chat, sender: anna, text: 'ABC-234' });
    expect(h.texts().at(-1)).toBe(texts.WRONG_CODE);

    const { code } = await createCode(t.db, null);
    await h.deliver({ chat, sender: anna, text: `here it is: ${code.toLowerCase()}` });
    expect(h.texts().at(-1)).toBe(
      texts.activated('group', { timezone: 'Europe/Warsaw', reminderTime: '09:00:00' }),
    );

    const household = await householdOf(chat.externalId);
    expect(household.status).toBe('active');
    expect(household.timezone).toBe('Europe/Warsaw');
    // Nothing from the pending phase was stored: only the bot's own messages.
    const stored = await messagesIn(household.chat_id);
    expect(stored.map((m) => m.direction)).toEqual(['out', 'out', 'out']);
    expect(h.agent.calls).toHaveLength(0);
  });

  it('allows 5 wrong codes an hour, then ignores codes', async () => {
    const h = await harness(t.db);
    const chat = group('act2');
    for (let i = 0; i < 5; i++)
      await h.deliver({ chat, sender: anna, text: `ZZZ-22${String(i + 2)}` });
    expect(h.texts().slice(-2)).toEqual([texts.WRONG_CODE, texts.CODE_ATTEMPTS_USED]);

    const sent = h.adapter.sent.length;
    const { code } = await createCode(t.db, null);
    await h.deliver({ chat, sender: anna, text: code });
    expect(h.adapter.sent).toHaveLength(sent);
    expect((await householdOf(chat.externalId)).status).toBe('pending');

    h.clock.ms += 60 * 60 * 1000;
    await h.deliver({ chat, sender: anna, text: code });
    expect((await householdOf(chat.externalId)).status).toBe('active');
  });

  it('greets a new DM once and stores no one', async () => {
    const h = await harness(t.db);
    const chat = dm('stranger');
    const stranger = person('Stranger', '19995550100');
    await h.deliver({ chat, sender: stranger, text: 'hi' });
    await h.deliver({ chat, sender: stranger, text: 'hello?' });
    expect(h.texts()).toEqual([texts.intro('dm')]);
    const people = await t.db
      .selectFrom('identities')
      .select('person_id')
      .where('external_id', '=', 'stranger@lid')
      .execute();
    expect(people).toEqual([]);
  });
});

describe('active households', () => {
  it('answers a mention through the agent, quoting it, and records everything', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'flow1', anna);
    await h.deliver({ chat, sender: tom, text: 'we have a pothos', externalId: 'M1' });

    expect(h.agent.calls.map((c) => [c.message.body, c.sender.display_name])).toEqual([
      ['we have a pothos', 'Tom'],
    ]);
    const last = h.adapter.lastSent();
    expect(last).toMatchObject({ text: 'echo: we have a pothos', quoteExternalId: 'M1' });

    const { chat_id } = await householdOf(chat.externalId);
    const stored = await messagesIn(chat_id);
    const trigger = stored.find((m) => m.external_id === 'M1');
    const reply = stored.find((m) => m.reply_to_id === trigger?.id);
    expect(trigger?.status).toBe('done');
    expect(reply).toMatchObject({ status: 'sent', external_id: last?.externalId, kind: 'reply' });
  });

  it('answers a redelivered message once', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'dup', anna);
    await h.deliver({ chat, sender: anna, text: 'once', externalId: 'D1' });
    await h.deliver({ chat, sender: anna, text: 'once', externalId: 'D1' });
    expect(h.agent.calls).toHaveLength(1);
  });

  it('takes replies to its own messages, and nothing else without a mention', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'reply', anna);
    const activation = h.adapter.lastSent();

    await h.deliver({ chat, sender: anna, text: 'dinner?', mentionsBot: false, externalId: 'X1' });
    await h.deliver({
      chat,
      sender: anna,
      text: 'replying to Tom',
      mentionsBot: false,
      quotedExternalId: 'X1',
    });
    expect(h.agent.calls).toHaveLength(0);

    await h.deliver({
      chat,
      sender: anna,
      text: 'a pothos and a fern',
      mentionsBot: false,
      quotedExternalId: activation?.externalId,
    });
    expect(h.agent.calls.map((c) => c.message.body)).toEqual(['a pothos and a fern']);
    expect(h.agent.calls[0]?.message.quoted_message_id).not.toBeNull();
    const { chat_id } = await householdOf(chat.externalId);
    expect((await messagesIn(chat_id)).filter((m) => m.direction === 'in')).toHaveLength(1);
  });

  it('skips triggers older than 12 hours', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'stale', anna);
    const sent = h.adapter.sent.length;
    await h.deliver({
      chat,
      sender: anna,
      text: 'from yesterday',
      sentAt: new Date(h.clock.ms - 13 * 60 * 60 * 1000),
    });
    expect(h.agent.calls).toHaveLength(0);
    expect(h.adapter.sent).toHaveLength(sent);
    const { chat_id } = await householdOf(chat.externalId);
    expect((await messagesIn(chat_id)).find((m) => m.direction === 'in')?.status).toBe(
      'skipped_stale',
    );
  });

  it("keeps a household's messages in order", async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'order', anna);
    h.agent.delayMs = 20;
    const order: string[] = [];
    h.agent.during = (input) => {
      order.push(input.message.body ?? '');
      return Promise.resolve();
    };
    await Promise.all([
      h.adapter.deliver({ chat, sender: anna, text: 'first' }),
      h.adapter.deliver({ chat, sender: anna, text: 'second' }),
      h.adapter.deliver({ chat, sender: anna, text: 'third' }),
    ]);
    await h.pipeline.idle();
    expect(order).toEqual(['first', 'second', 'third']);
    expect(h.texts().slice(-3)).toEqual(['echo: first', 'echo: second', 'echo: third']);
  });

  it('answers photos and the daily cap without the model', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'fixed', anna);
    await h.deliver({ chat, sender: anna, text: 'what is this?', hasMedia: true });
    expect(h.texts().at(-1)).toBe(texts.PHOTO_RECEIVED);

    const household = await householdOf(chat.externalId);
    await t.db
      .updateTable('households')
      .set({ daily_llm_cap: 0 })
      .where('id', '=', household.id)
      .execute();
    await h.deliver({ chat, sender: anna, text: 'water?' });
    expect(h.texts().at(-1)).toBe(texts.CAP_REACHED);
    expect(h.agent.calls).toHaveLength(0);
  });

  it("sends the agent's fallback and marks the trigger failed when the model fails", async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'fail', anna);
    h.agent.fail = true;
    await h.deliver({ chat, sender: anna, text: 'hm', externalId: 'F1' });
    expect(h.texts().at(-1)).toBe('fallback');
    const { chat_id } = await householdOf(chat.externalId);
    expect((await messagesIn(chat_id)).find((m) => m.external_id === 'F1')?.status).toBe('failed');
  });

  it('marks the trigger and reply failed when sending fails for good', async () => {
    const h = await harness(t.db, { failSends: true });
    const chat = group('nosend');
    await t.db.transaction().execute(async (trx) => {
      const household = await trx
        .insertInto('households')
        .values({ status: 'active' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('chats')
        .values({
          household_id: household.id,
          channel: 'fake',
          external_id: chat.externalId,
          kind: 'group',
        })
        .execute();
    });
    await h.deliver({ chat, sender: anna, text: 'hello', externalId: 'S1' });
    const { chat_id } = await householdOf(chat.externalId);
    const stored = await messagesIn(chat_id);
    expect(stored.map((m) => [m.direction, m.status])).toEqual([
      ['in', 'failed'],
      ['out', 'failed'],
    ]);
  });
});

describe('privacy commands', () => {
  it('answers privacy without the model', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'priv', anna);
    await h.deliver({ chat, sender: anna, text: 'privacy' });
    expect(h.texts().at(-1)).toBe(texts.privacy('group'));
    expect(h.agent.calls).toHaveLength(0);
  });

  it('deletes the household data after a DELETE reply, and resets the chat', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'del', anna);
    const household = await householdOf(chat.externalId);
    await t.db
      .insertInto('plants')
      .values({ household_id: household.id, name: 'Pothos' })
      .execute();
    await h.deliver({ chat, sender: tom, text: 'hello' });

    await h.deliver({ chat, sender: anna, text: 'delete our data' });
    const ask = h.adapter.lastSent();
    expect(ask?.text).toBe(texts.DELETE_ASK);

    await h.deliver({
      chat,
      sender: anna,
      text: 'DELETE',
      mentionsBot: false,
      quotedExternalId: ask?.externalId,
    });
    expect(h.texts().at(-1)).toBe(texts.deleted('group'));

    const after = await householdOf(chat.externalId);
    expect(after.status).toBe('pending');
    const plants = await t.db
      .selectFrom('plants')
      .select('id')
      .where('household_id', '=', household.id)
      .execute();
    expect(plants).toEqual([]);
    const members = await t.db
      .selectFrom('memberships')
      .select('person_id')
      .where('household_id', '=', household.id)
      .execute();
    expect(members).toEqual([]);
    // Only the "deleted" message is left.
    expect((await messagesIn(household.chat_id)).map((m) => m.body)).toEqual([
      texts.deleted('group'),
    ]);

    // Back to pending: a plain mention is ignored now.
    await h.deliver({ chat, sender: anna, text: 'water?' });
    expect(h.agent.calls).toHaveLength(1); // only "hello"
  });

  it('lets a DELETE confirmation expire after 10 minutes', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'delexp', anna);
    await h.deliver({ chat, sender: anna, text: 'delete our data' });
    h.clock.ms += 11 * 60 * 1000;
    await h.deliver({ chat, sender: anna, text: 'DELETE' });
    expect(h.texts().at(-1)).toBe(texts.DELETE_EXPIRED);
    expect((await householdOf(chat.externalId)).status).toBe('active');
  });

  it('forgets a person but keeps the care they logged', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'forget', anna);
    await h.deliver({ chat, sender: tom, text: 'watered it' });
    const tomId = (
      await t.db
        .selectFrom('identities')
        .select('person_id')
        .where('external_id', '=', 'tom@lid')
        .executeTakeFirstOrThrow()
    ).person_id;
    const household = await householdOf(chat.externalId);
    const plant = await t.db
      .insertInto('plants')
      .values({ household_id: household.id, name: 'Fern' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.db
      .insertInto('care_events')
      .values({
        plant_id: plant.id,
        person_id: tomId,
        task_type: 'water',
        action: 'done',
        occurred_on: '2026-11-29',
      })
      .execute();

    await h.deliver({ chat, sender: tom, text: 'forget me' });
    expect(h.texts().at(-1)).toBe(texts.FORGOTTEN);

    expect(await t.db.selectFrom('people').select('id').where('id', '=', tomId).execute()).toEqual(
      [],
    );
    const events = await t.db
      .selectFrom('care_events')
      .select('person_id')
      .where('plant_id', '=', plant.id)
      .execute();
    expect(events).toEqual([{ person_id: null }]);
    const tomMessages = (await messagesIn(household.chat_id)).filter((m) => m.direction === 'in');
    expect(tomMessages.every((m) => m.body === null || m.sender_person_id !== null)).toBe(true);
  });
});

describe('admin', () => {
  const admin = person('Admin', '48600000099');

  it('creates codes in its DM, stores them only as hashes, and they activate a chat', async () => {
    const h = await harness(t.db);
    await makeAdmin(h, admin);
    const chat = dm('admin');
    await h.deliver({ chat, sender: admin, text: '/code' });
    const reply = h.texts().at(-1) ?? '';
    const code = /New code: (\S+)/.exec(reply)?.[1];
    expect(code).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);

    const stored = await messagesIn((await householdOf(chat.externalId)).chat_id);
    expect(stored.some((m) => (m.body ?? '').includes(code ?? '?'))).toBe(false);

    const friends = group('friends');
    await h.deliver({ chat: friends, sender: tom, text: code ?? '' });
    expect((await householdOf(friends.externalId)).status).toBe('active');
  });

  it('lists, deactivates, reports usage and health', async () => {
    const h = await harness(t.db);
    await makeAdmin(h, admin);
    const chat = dm('admin2');
    const target = await activeGroup(h, 'target', anna);
    const id = (await householdOf(target.externalId)).id;

    await h.deliver({ chat, sender: admin, text: '/households' });
    expect(h.texts().at(-1)).toContain(`${id.slice(0, 8)} active group`);

    await h.deliver({ chat, sender: admin, text: `/deactivate ${id.slice(0, 8)}` });
    expect(h.texts().at(-1)).toBe(`${id.slice(0, 8)} deactivated (was active).`);
    const sent = h.adapter.sent.length;
    await h.deliver({ chat: target, sender: anna, text: 'still there?' });
    expect(h.adapter.sent).toHaveLength(sent);

    await h.deliver({ chat, sender: admin, text: '/usage' });
    expect(h.texts().at(-1)).toBeDefined();
    await h.deliver({ chat, sender: admin, text: '/health' });
    expect(h.texts().at(-1)).toContain('WhatsApp: connected');
    await h.deliver({ chat, sender: admin, text: '/what' });
    expect(h.texts().at(-1)).toContain('Unknown command /what');
  });

  it('treats a slash from anyone else as an ordinary message', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'slash', anna);
    await h.deliver({ chat, sender: anna, text: '/code' });
    expect(h.agent.calls.map((c) => c.message.body)).toEqual(['/code']);
  });
});

describe('group lifecycle', () => {
  it('goes inactive when removed and resumes when added back', async () => {
    const h = await harness(t.db);
    const chat = await activeGroup(h, 'life', anna);
    await h.event('removed', chat);
    expect((await householdOf(chat.externalId)).status).toBe('inactive');

    await h.deliver({ chat, sender: anna, text: 'hello?' });
    expect(h.agent.calls).toHaveLength(0);

    await h.event('added', chat);
    expect((await householdOf(chat.externalId)).status).toBe('active');
    expect(h.texts().at(-1)).toBe(texts.welcomeBack());
  });
});
