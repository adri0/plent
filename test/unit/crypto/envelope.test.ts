import { describe, expect, it } from 'vitest';

import { DataKey } from '../../../src/crypto/envelope.ts';

const plaintext = Buffer.from('{"noiseKey":"secret"}');

describe('DataKey', () => {
  it('round-trips a value under the same aad', () => {
    const key = DataKey.generate();
    expect(key.decrypt(key.encrypt(plaintext, 'creds'), 'creds')).toEqual(plaintext);
  });

  it('uses a fresh nonce each time', () => {
    const key = DataKey.generate();
    const a = key.encrypt(plaintext, 'creds');
    const b = key.encrypt(plaintext, 'creds');
    expect(a.equals(b)).toBe(false);
    expect(a.length).toBe(12 + plaintext.length + 16);
  });

  it('refuses a value moved to another row', () => {
    const key = DataKey.generate();
    const sealed = key.encrypt(plaintext, 'session:1');
    expect(() => key.decrypt(sealed, 'session:2')).toThrow();
  });

  it('refuses a changed value', () => {
    const key = DataKey.generate();
    const sealed = key.encrypt(plaintext, 'creds');
    sealed[14] = (sealed[14] ?? 0) ^ 1;
    expect(() => key.decrypt(sealed, 'creds')).toThrow();
  });

  it('refuses a value sealed with another key', () => {
    const sealed = DataKey.generate().encrypt(plaintext, 'creds');
    expect(() => DataKey.generate().decrypt(sealed, 'creds')).toThrow();
  });

  it('refuses a truncated value and a key of the wrong size', () => {
    expect(() => DataKey.generate().decrypt(Buffer.alloc(20), 'creds')).toThrow(/too short/);
    expect(() => new DataKey(Buffer.alloc(16))).toThrow(/32 bytes/);
  });

  it('round-trips through its exported key', () => {
    const key = DataKey.generate();
    const copy = new DataKey(key.exportForWrapping());
    expect(copy.decrypt(key.encrypt(plaintext, 'creds'), 'creds')).toEqual(plaintext);
  });
});
