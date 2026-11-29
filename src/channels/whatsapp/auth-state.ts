import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from 'baileys';

import type { DataKey } from '../../crypto/envelope.ts';
import type { Db } from '../../db/client.ts';

// Baileys' auth state (creds and signal keys) in `wa_auth_state`, one row per value under
// 'creds' or '<type>:<id>', each AES-256-GCM encrypted with the data key and its row key as AAD.

export const CREDS_KEY = 'creds';

export interface PostgresAuthState {
  state: AuthenticationState;
  saveCreds(): Promise<void>;
  // Whether creds were found, i.e. the number has been paired before.
  readonly existing: boolean;
}

export function rowKey(type: keyof SignalDataTypeMap, id: string): string {
  return `${type}:${id}`;
}

export async function usePostgresAuthState(db: Db, dataKey: DataKey): Promise<PostgresAuthState> {
  const seal = (key: string, value: unknown): Buffer =>
    dataKey.encrypt(Buffer.from(JSON.stringify(value, BufferJSON.replacer), 'utf8'), key);
  const open = (key: string, sealed: Buffer): unknown =>
    JSON.parse(dataKey.decrypt(sealed, key).toString('utf8'), BufferJSON.reviver);

  const credsRow = await db
    .selectFrom('wa_auth_state')
    .select('value_encrypted')
    .where('key', '=', CREDS_KEY)
    .executeTakeFirst();
  const creds =
    credsRow === undefined
      ? initAuthCreds()
      : (open(CREDS_KEY, credsRow.value_encrypted) as AuthenticationCreds);

  return {
    existing: credsRow !== undefined,
    state: {
      creds,
      keys: {
        async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
          const result: Record<string, SignalDataTypeMap[T]> = {};
          if (ids.length === 0) return result;
          const byKey = new Map(ids.map((id) => [rowKey(type, id), id]));
          const rows = await db
            .selectFrom('wa_auth_state')
            .select(['key', 'value_encrypted'])
            .where('key', 'in', [...byKey.keys()])
            .execute();
          for (const row of rows) {
            const id = byKey.get(row.key);
            if (id === undefined) continue;
            let value = open(row.key, row.value_encrypted);
            if (type === 'app-state-sync-key' && value !== null) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
            }
            result[id] = value as SignalDataTypeMap[T];
          }
          return result;
        },

        async set(data: SignalDataSet) {
          const upserts: { key: string; value_encrypted: Buffer }[] = [];
          const deletes: string[] = [];
          for (const [type, values] of Object.entries(data)) {
            for (const [id, value] of Object.entries(values)) {
              const key = rowKey(type as keyof SignalDataTypeMap, id);
              if (value === null || value === undefined) deletes.push(key);
              else upserts.push({ key, value_encrypted: seal(key, value) });
            }
          }
          if (upserts.length === 0 && deletes.length === 0) return;
          await db.transaction().execute(async (trx) => {
            if (upserts.length > 0) {
              await trx
                .insertInto('wa_auth_state')
                .values(upserts)
                .onConflict((oc) =>
                  oc.column('key').doUpdateSet((eb) => ({
                    value_encrypted: eb.ref('excluded.value_encrypted'),
                    updated_at: new Date(),
                  })),
                )
                .execute();
            }
            if (deletes.length > 0) {
              await trx.deleteFrom('wa_auth_state').where('key', 'in', deletes).execute();
            }
          });
        },

        async clear() {
          await db.deleteFrom('wa_auth_state').where('key', '<>', CREDS_KEY).execute();
        },
      },
    },

    async saveCreds() {
      await db
        .insertInto('wa_auth_state')
        .values({ key: CREDS_KEY, value_encrypted: seal(CREDS_KEY, creds) })
        .onConflict((oc) =>
          oc.column('key').doUpdateSet((eb) => ({
            value_encrypted: eb.ref('excluded.value_encrypted'),
            updated_at: new Date(),
          })),
        )
        .execute();
    },
  };
}

// Removes the whole session, creds included: after a logout the number has to be paired again.
export async function deleteAuthState(db: Db): Promise<void> {
  await db.deleteFrom('wa_auth_state').execute();
}
