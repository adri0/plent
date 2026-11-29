import { describe, expect, it } from 'vitest';

import type { SentMessage } from '../../../src/channels/fake/adapter.ts';
import { useTestDb } from '../db.ts';
import { activeGroup, harness, person, type Harness } from './harness.ts';

// A crash is a pipeline that hangs where the process would have died: it's abandoned, and a
// new one starts on the same database, as after a restart. One database per scenario's chats,
// run in order, since recovery looks at every unfinished trigger.

const t = useTestDb();
const anna = person('Anna', '48600000001');
const never = new Promise<never>(() => undefined);

async function triggers(chatExternalId: string) {
  return t.db
    .selectFrom('messages')
    .innerJoin('chats', 'chats.id', 'messages.chat_id')
    .select(['messages.status', 'messages.direction', 'messages.body'])
    .where('chats.external_id', '=', chatExternalId)
    .orderBy('messages.created_at')
    .execute();
}

// Delivers without waiting for the pipeline to finish (it won't: it "crashes").
async function deliverAndCrash(
  h: Harness,
  chat: Parameters<Harness['deliver']>[0]['chat'],
  text: string,
) {
  h.clock.ms += 1_000;
  await h.adapter.deliver({ chat, sender: anna, text, sentAt: new Date(h.clock.ms) });
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe('crash and restart', () => {
  it('runs a trigger again when the process died while the agent ran', async () => {
    const before = await harness(t.db);
    const chat = await activeGroup(before, 'crash-agent', anna);
    before.agent.during = () => never;
    await deliverAndCrash(before, chat, 'we have a fern');
    expect(before.agent.calls).toHaveLength(1);
    expect((await triggers(chat.externalId)).at(-1)?.status).toBe('processing');

    const after = await harness(t.db);
    await after.pipeline.idle();
    expect(after.agent.calls.map((c) => c.message.body)).toEqual(['we have a fern']);
    expect(after.texts()).toEqual(['echo: we have a fern']);
    expect((await triggers(chat.externalId)).filter((m) => m.direction === 'in')).toEqual([
      { status: 'done', direction: 'in', body: 'we have a fern' },
    ]);
  });

  it("doesn't answer twice when the process died after sending", async () => {
    const before = await harness(t.db);
    const chat = await activeGroup(before, 'crash-send', anna);
    const sent: SentMessage[] = [];
    before.adapter.send = (message) => {
      sent.push({ ...message, externalId: 'maybe' });
      return never;
    };
    await deliverAndCrash(before, chat, 'water the fern?');
    expect(sent.map((m) => m.text)).toEqual(['echo: water the fern?']);

    const after = await harness(t.db);
    await after.pipeline.idle();
    expect(after.agent.calls).toHaveLength(0);
    expect(after.adapter.sent).toHaveLength(0);
    const rows = await triggers(chat.externalId);
    expect(rows.find((m) => m.body === 'water the fern?')?.status).toBe('done');
    expect(rows.find((m) => m.body === 'echo: water the fern?')?.status).toBe('pending');
  });

  it('processes triggers stored while stopping, and skips stale ones', async () => {
    const before = await harness(t.db);
    const chat = await activeGroup(before, 'stopped', anna);
    await before.pipeline.stop();
    await before.deliver({ chat, sender: anna, text: 'during the deploy' });
    expect(before.agent.calls).toHaveLength(0);
    await t.db
      .updateTable('messages')
      .set({ created_at: new Date(before.clock.ms - 13 * 60 * 60 * 1000) })
      .where('body', '=', 'during the deploy')
      .execute();
    await before.deliver({ chat, sender: anna, text: 'just now' });

    const after = await harness(t.db);
    await after.pipeline.idle();
    expect(after.agent.calls.map((c) => c.message.body)).toEqual(['just now']);
    const statuses = (await triggers(chat.externalId))
      .filter((m) => m.direction === 'in')
      .map((m) => [m.body, m.status]);
    expect(statuses).toEqual([
      ['during the deploy', 'skipped_stale'],
      ['just now', 'done'],
    ]);
  });
});
