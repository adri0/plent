import { proto } from 'baileys';
import { describe, expect, it } from 'vitest';

import {
  CREDS_KEY,
  deleteAuthState,
  usePostgresAuthState,
} from '../../../src/channels/whatsapp/auth-state.ts';
import { DataKey } from '../../../src/crypto/envelope.ts';
import { useTestDb } from '../db.ts';

// One database for the file, and the tests build on each other's rows in order.
const t = useTestDb();
const dataKey = DataKey.generate();

describe('usePostgresAuthState', () => {
  it('starts with fresh creds and saves them', async () => {
    const auth = await usePostgresAuthState(t.db, dataKey);
    expect(auth.existing).toBe(false);
    Object.assign(auth.state.creds, { registrationId: 4242 }); // as Baileys does on creds.update
    await auth.saveCreds();

    const again = await usePostgresAuthState(t.db, dataKey);
    expect(again.existing).toBe(true);
    expect(again.state.creds.registrationId).toBe(4242);
    expect(again.state.creds.noiseKey.private).toEqual(auth.state.creds.noiseKey.private);
    expect(Buffer.isBuffer(again.state.creds.noiseKey.private)).toBe(true);
  });

  it('stores signal keys encrypted and reads them back', async () => {
    const { state } = await usePostgresAuthState(t.db, dataKey);
    const preKey = { public: Buffer.from('pub-1'), private: Buffer.from('priv-1') };
    await state.keys.set({
      'pre-key': { '1': preKey },
      session: { 'alice.0': Buffer.from('session-bytes') },
      'lid-mapping': { '48600000001': '1234@lid' },
    });

    const preKeys = await state.keys.get('pre-key', ['1', '2']);
    expect(preKeys).toEqual({ '1': preKey });
    const sessions = await state.keys.get('session', ['alice.0']);
    expect(Buffer.from(sessions['alice.0'] ?? [])).toEqual(Buffer.from('session-bytes'));
    expect(await state.keys.get('lid-mapping', ['48600000001'])).toEqual({
      '48600000001': '1234@lid',
    });
    expect(await state.keys.get('session', [])).toEqual({});

    const rows = await t.db.selectFrom('wa_auth_state').selectAll().execute();
    for (const row of rows) {
      expect(row.value_encrypted.includes(Buffer.from('session-bytes'))).toBe(false);
      expect(row.value_encrypted.includes(Buffer.from('1234@lid'))).toBe(false);
    }
  });

  it('overwrites and deletes keys', async () => {
    const { state } = await usePostgresAuthState(t.db, dataKey);
    await state.keys.set({ session: { 'alice.0': Buffer.from('newer') } });
    expect(Buffer.from((await state.keys.get('session', ['alice.0']))['alice.0'] ?? [])).toEqual(
      Buffer.from('newer'),
    );
    await state.keys.set({ 'pre-key': { '1': null } });
    expect(await state.keys.get('pre-key', ['1'])).toEqual({});
  });

  it('returns app-state sync keys as protobuf objects', async () => {
    const { state } = await usePostgresAuthState(t.db, dataKey);
    const keyData = proto.Message.AppStateSyncKeyData.fromObject({
      keyData: Buffer.from('key-data'),
      timestamp: 1700000000,
    });
    await state.keys.set({ 'app-state-sync-key': { AAAA: keyData } });
    const got = (await state.keys.get('app-state-sync-key', ['AAAA'])).AAAA;
    expect(got).toBeInstanceOf(proto.Message.AppStateSyncKeyData);
    expect(Buffer.from(got?.keyData ?? [])).toEqual(Buffer.from('key-data'));
  });

  it('refuses a value copied to another row', async () => {
    const creds = await t.db
      .selectFrom('wa_auth_state')
      .select('value_encrypted')
      .where('key', '=', CREDS_KEY)
      .executeTakeFirstOrThrow();
    await t.db
      .updateTable('wa_auth_state')
      .set({ value_encrypted: creds.value_encrypted })
      .where('key', '=', 'session:alice.0')
      .execute();
    const { state } = await usePostgresAuthState(t.db, dataKey);
    await expect(state.keys.get('session', ['alice.0'])).rejects.toThrow();
  });

  it('cannot be read with another data key', async () => {
    await expect(usePostgresAuthState(t.db, DataKey.generate())).rejects.toThrow();
  });

  it('clears the keys but keeps creds; deleteAuthState removes everything', async () => {
    const { state } = await usePostgresAuthState(t.db, dataKey);
    await state.keys.clear?.();
    expect(
      (await t.db.selectFrom('wa_auth_state').select('key').execute()).map((r) => r.key),
    ).toEqual([CREDS_KEY]);
    await deleteAuthState(t.db);
    expect((await usePostgresAuthState(t.db, dataKey)).existing).toBe(false);
  });
});
