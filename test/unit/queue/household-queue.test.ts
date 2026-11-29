import { describe, expect, it } from 'vitest';

import { HouseholdQueue } from '../../../src/queue/household-queue.ts';

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('HouseholdQueue', () => {
  it('keeps each household in order and limits concurrency overall', async () => {
    const log: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const queue = new HouseholdQueue<string>(async (household, job) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      log.push(`start ${household}:${job}`);
      await tick();
      log.push(`end ${household}:${job}`);
      running--;
    }, 3);

    for (const h of ['a', 'b', 'c', 'd', 'e']) {
      queue.push(h, '1');
      queue.push(h, '2');
    }
    expect(queue.size).toBe(10);
    await queue.idle();

    expect(maxRunning).toBe(3);
    expect(queue.size).toBe(0);
    for (const h of ['a', 'b', 'c', 'd', 'e']) {
      expect(log.indexOf(`end ${h}:1`)).toBeLessThan(log.indexOf(`start ${h}:2`));
    }
  });

  it('goes on after a failing job', async () => {
    const done: string[] = [];
    const queue = new HouseholdQueue<string>((_h, job) => {
      if (job === 'bad') return Promise.reject(new Error('boom'));
      done.push(job);
      return Promise.resolve();
    });
    queue.push('a', 'bad');
    queue.push('a', 'good');
    await queue.idle();
    expect(done).toEqual(['good']);
  });

  it('is idle at once when empty', async () => {
    await new HouseholdQueue<string>(() => Promise.resolve()).idle();
  });
});
