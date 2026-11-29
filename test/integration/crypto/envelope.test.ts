import { describe, expect, it } from 'vitest';

import { loadDataKey, MissingDataKeyError } from '../../../src/crypto/envelope.ts';
import { FakeKeyWrapper } from '../../support/fake-key-wrapper.ts';
import { useTestDb } from '../db.ts';

const t = useTestDb();

describe('loadDataKey', () => {
  it('fails without a stored key unless asked to create one', async () => {
    await expect(loadDataKey(t.db, new FakeKeyWrapper(), { name: 'none' })).rejects.toThrow(
      MissingDataKeyError,
    );
  });

  it('creates the key once and unwraps the same key afterwards', async () => {
    const wrapper = new FakeKeyWrapper();
    const first = await loadDataKey(t.db, wrapper, { name: 'k1', create: true });
    const again = await loadDataKey(t.db, wrapper, { name: 'k1' });
    const alsoAgain = await loadDataKey(t.db, wrapper, { name: 'k1', create: true });
    const sealed = first.encrypt(Buffer.from('x'), 'creds');
    expect(again.decrypt(sealed, 'creds')).toEqual(Buffer.from('x'));
    expect(alsoAgain.decrypt(sealed, 'creds')).toEqual(Buffer.from('x'));
    expect(wrapper.wrapCalls).toBe(1);

    const row = await t.db
      .selectFrom('crypto_keys')
      .selectAll()
      .where('name', '=', 'k1')
      .executeTakeFirstOrThrow();
    expect(row.kms_key).toBe(wrapper.keyName);
    expect(row.wrapped_dek.equals(first.exportForWrapping())).toBe(false);
  });

  it('keeps the first key when two creators race', async () => {
    const wrapper = new FakeKeyWrapper();
    const [a, b] = await Promise.all([
      loadDataKey(t.db, wrapper, { name: 'k2', create: true }),
      loadDataKey(t.db, wrapper, { name: 'k2', create: true }),
    ]);
    expect(a.exportForWrapping()).toEqual(b.exportForWrapping());
  });

  it('refuses a key wrapped by another KMS key', async () => {
    await loadDataKey(t.db, new FakeKeyWrapper('kek-a'), { name: 'k3', create: true });
    await expect(loadDataKey(t.db, new FakeKeyWrapper('kek-b'), { name: 'k3' })).rejects.toThrow(
      /wrapped by kek-a/,
    );
  });
});
