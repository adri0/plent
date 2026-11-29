import { describe, expect, it } from 'vitest';

import { FakeAdapter } from '../../../src/channels/fake/adapter.ts';
import { createLogger } from '../../../src/ops/logger.ts';
import { OutboundSender, typingMs } from '../../../src/outbound/sender.ts';

const chat = { channel: 'fake', externalId: 'g1', kind: 'group' as const };

function setup(options: { retryDelaysMs?: number[]; typing?: boolean } = {}) {
  let clock = 0;
  const sleeps: number[] = [];
  const adapter = new FakeAdapter();
  const sender = new OutboundSender({
    adapter,
    logger: createLogger('silent'),
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    ...options,
  });
  return { adapter, sender, sleeps };
}

describe('OutboundSender', () => {
  it('types, then sends, one per second at most', async () => {
    const { adapter, sender, sleeps } = setup();
    await Promise.all([sender.send({ chat, text: 'a' }), sender.send({ chat, text: 'b' })]);
    expect(adapter.sent.map((m) => m.text)).toEqual(['a', 'b']);
    expect(adapter.typing.map((t) => t.typing)).toEqual([true, false, true, false]);
    // typing for 'a'; typing for 'b' already covers the 1 s gap
    expect(sleeps).toEqual([typingMs('a'), typingMs('b')]);
  });

  it('keeps a 1 s gap without typing', async () => {
    const { adapter, sender, sleeps } = setup({ typing: false });
    await Promise.all([sender.send({ chat, text: 'a' }), sender.send({ chat, text: 'b' })]);
    expect(adapter.sent).toHaveLength(2);
    expect(sleeps).toEqual([1_000]);
  });

  it('types 1 to 3 seconds by length', () => {
    expect(typingMs('ok')).toBe(1_000);
    expect(typingMs('x'.repeat(100))).toBe(2_100);
    expect(typingMs('x'.repeat(1_000))).toBe(3_000);
  });

  it('retries a failed send, then gives up', async () => {
    const { adapter, sender, sleeps } = setup({ retryDelaysMs: [10, 20] });
    let failures = 1;
    const send = adapter.send.bind(adapter);
    adapter.send = (message) => {
      if (failures-- > 0) return Promise.reject(new Error('not connected'));
      return send(message);
    };
    await expect(sender.send({ chat, text: 'once' })).resolves.toEqual({ externalId: 'out-1' });
    expect(sleeps).toContain(10);

    adapter.send = () => Promise.reject(new Error('not connected'));
    await expect(sender.send({ chat, text: 'never' })).rejects.toThrow(/not connected/);
    await expect(sender.send({ chat, text: 'after' })).rejects.toThrow(); // still failing
  });
});
