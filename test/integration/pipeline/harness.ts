import type { Agent, AgentInput, AgentResult } from '../../../src/agent/agent.ts';
import { FakeAdapter } from '../../../src/channels/fake/adapter.ts';
import type { ChatRef, InboundMessage, SenderRef } from '../../../src/channels/types.ts';
import type { Db } from '../../../src/db/client.ts';
import { createCode } from '../../../src/domain/activation.ts';
import { seedAdmin } from '../../../src/domain/admin.ts';
import { createLogger } from '../../../src/ops/logger.ts';
import { OutboundSender } from '../../../src/outbound/sender.ts';
import { Pipeline } from '../../../src/pipeline/pipeline.ts';

// A pipeline on the fake adapter with a scripted agent and a clock the test moves.

export const CHANNEL = 'fake';

export class ScriptedAgent implements Agent {
  readonly calls: AgentInput[] = [];
  reply: (input: AgentInput) => string = (input) => `echo: ${input.message.body ?? ''}`;
  fail = false;
  delayMs = 0;
  // Called while the agent "runs", e.g. to simulate a crash.
  during: ((input: AgentInput) => Promise<void>) | undefined;

  async handle(input: AgentInput): Promise<AgentResult> {
    this.calls.push(input);
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.during !== undefined) await this.during(input);
    const base = { effects: [], steps: 1, usage: { inputTokens: 0, outputTokens: 0 } };
    return this.fail
      ? { ...base, status: 'failed', reply: 'fallback' }
      : { ...base, status: 'ok', reply: this.reply(input) };
  }
}

export interface Harness {
  db: Db;
  adapter: FakeAdapter;
  agent: ScriptedAgent;
  pipeline: Pipeline;
  clock: { ms: number };
  deliver(message: Partial<InboundMessage> & { chat: ChatRef; sender: SenderRef }): Promise<void>;
  event(type: 'added' | 'removed', chat: ChatRef): Promise<void>;
  texts(): string[];
  restart(): Promise<void>;
}

export function group(id: string): ChatRef {
  return { channel: CHANNEL, externalId: `${id}@g.us`, kind: 'group' };
}

export function dm(id: string): ChatRef {
  return { channel: CHANNEL, externalId: `${id}@lid`, kind: 'dm' };
}

// A person with a phone JID (the time zone comes from its country code) and a LID.
export function person(name: string, phone: string): SenderRef {
  return {
    channel: CHANNEL,
    displayName: name,
    identities: [
      { externalId: `${name.toLowerCase()}@lid`, idType: 'lid' },
      { externalId: `${phone}@s.whatsapp.net`, idType: 'pn' },
    ],
  };
}

export async function harness(db: Db, options: { failSends?: boolean } = {}): Promise<Harness> {
  const adapter = new FakeAdapter(CHANNEL);
  if (options.failSends === true) adapter.send = () => Promise.reject(new Error('not connected'));
  const agent = new ScriptedAgent();
  const clock = { ms: Date.now() };
  const logger = createLogger('silent');

  const build = (): Pipeline => {
    const pipeline: Pipeline = new Pipeline({
      db,
      agent,
      sender: new OutboundSender({
        adapter,
        logger,
        typing: false,
        minIntervalMs: 0,
        retryDelaysMs: [],
      }),
      logger,
      now: () => Temporal.Instant.fromEpochMilliseconds(clock.ms),
      health: () =>
        Promise.resolve({
          whatsappConnected: true,
          queued: pipeline.queued,
          startedAt: new Date(clock.ms),
        }),
    });
    return pipeline;
  };

  const h: Harness = {
    db,
    adapter,
    agent,
    pipeline: build(),
    clock,
    async deliver(message) {
      h.clock.ms += 1_000; // messages a second apart, as in a chat
      await adapter.deliver({ sentAt: new Date(clock.ms), text: '', ...message });
      await h.pipeline.idle();
    },
    async event(type, chat) {
      await adapter.emit({ type, chat });
      await h.pipeline.idle();
    },
    texts: () => adapter.sent.map((m) => m.text),
    async restart() {
      await h.pipeline.stop();
      h.pipeline = build();
      await adapter.start(h.pipeline.handlers);
      await h.pipeline.start();
      await h.pipeline.idle();
    },
  };
  await adapter.start(h.pipeline.handlers);
  await h.pipeline.start();
  return h;
}

// An active group with `who` as a member, through the real activation flow.
export async function activeGroup(h: Harness, id: string, who: SenderRef): Promise<ChatRef> {
  const chat = group(id);
  const { code } = await createCode(h.db, null, new Date(h.clock.ms));
  await h.deliver({ chat, sender: who, text: code });
  return chat;
}

export async function makeAdmin(h: Harness, who: SenderRef): Promise<void> {
  const pn = who.identities.find((i) => i.idType === 'pn');
  if (pn === undefined) throw new Error('admin needs a phone id');
  await seedAdmin(h.db, {
    channel: CHANNEL,
    externalId: pn.externalId,
    idType: 'pn',
    displayName: who.displayName,
  });
}
