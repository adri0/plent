import { describe, expect, it } from 'vitest';

import { BOT_NAME } from '../../src/bot.ts';

describe('bot', () => {
  it('names the bot Ent', () => {
    expect(BOT_NAME).toBe('Ent');
  });
});
