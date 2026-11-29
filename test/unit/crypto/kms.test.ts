import { describe, expect, it } from 'vitest';

import { kmsKeyWrapper, type KmsClient } from '../../../src/crypto/kms.ts';

const KEY = 'projects/p/locations/europe-west4/keyRings/plent/cryptoKeys/auth-state-kek';

// Reverses the bytes: enough to see the wrapper sends and returns the right fields.
function fakeClient(names: string[]): KmsClient {
  return {
    encrypt({ name, plaintext }) {
      names.push(name);
      return Promise.resolve([{ ciphertext: Buffer.from(plaintext).reverse() }]);
    },
    decrypt({ name, ciphertext }) {
      names.push(name);
      return Promise.resolve([{ plaintext: Buffer.from(ciphertext).reverse().toString('base64') }]);
    },
  };
}

describe('kmsKeyWrapper', () => {
  it('wraps and unwraps through the named key', async () => {
    const names: string[] = [];
    const wrapper = kmsKeyWrapper(KEY, fakeClient(names));
    const dataKey = Buffer.from('0123456789abcdef0123456789abcdef');
    const wrapped = await wrapper.wrap(dataKey);
    expect(wrapped.equals(dataKey)).toBe(false);
    expect(await wrapper.unwrap(wrapped)).toEqual(dataKey);
    expect(names).toEqual([KEY, KEY]);
    expect(wrapper.keyName).toBe(KEY);
  });

  it('fails when KMS returns nothing', async () => {
    const wrapper = kmsKeyWrapper(KEY, {
      encrypt: () => Promise.resolve([{ ciphertext: null }]),
      decrypt: () => Promise.resolve([{}]),
    });
    await expect(wrapper.wrap(Buffer.alloc(32))).rejects.toThrow(/no ciphertext/);
    await expect(wrapper.unwrap(Buffer.alloc(32))).rejects.toThrow(/no plaintext/);
  });
});
