import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { Db } from '../db/client.ts';

// Envelope encryption for the WhatsApp auth state (design: "Auth-state encryption"). A Cloud KMS
// key-encryption key wraps one 256-bit data key, stored only wrapped in `crypto_keys`. The app
// unwraps it once at startup and keeps it in memory; values are AES-256-GCM encrypted with it.

export const AUTH_STATE_KEY_NAME = 'wa-auth-dek';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// Wraps and unwraps data keys with a key-encryption key that never leaves its service.
export interface KeyWrapper {
  readonly keyName: string; // the KEK's resource name, stored next to the wrapped key
  wrap(dataKey: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer): Promise<Buffer>;
}

export class DataKey {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`a data key is ${String(KEY_BYTES)} bytes, got ${String(key.length)}`);
    }
    this.#key = Buffer.from(key);
  }

  static generate(): DataKey {
    return new DataKey(randomBytes(KEY_BYTES));
  }

  // The raw key, only to wrap it.
  exportForWrapping(): Buffer {
    return Buffer.from(this.#key);
  }

  // nonce || ciphertext || tag, with a fresh random nonce. `aad` binds the value to where it is
  // stored (the row's key), so a value copied to another row fails to decrypt.
  encrypt(plaintext: Buffer, aad: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
  }

  // Throws if the value was changed, encrypted with another key or stored under another `aad`.
  decrypt(sealed: Buffer, aad: string): Buffer {
    if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new Error('encrypted value is too short');
    const nonce = sealed.subarray(0, NONCE_BYTES);
    const tag = sealed.subarray(sealed.length - TAG_BYTES);
    const ciphertext = sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
}

export class MissingDataKeyError extends Error {
  constructor(name: string) {
    super(`no data key '${name}' in crypto_keys: pair the WhatsApp number first (npm run wa:pair)`);
    this.name = 'MissingDataKeyError';
  }
}

// Unwraps the stored data key. With `create`, makes, wraps and stores one if there is none yet
// (the pairing script); the app itself only loads it, so a missing key is an error there rather
// than a fresh key that can't read the stored state.
export async function loadDataKey(
  db: Db,
  wrapper: KeyWrapper,
  options: { name?: string; create?: boolean } = {},
): Promise<DataKey> {
  const name = options.name ?? AUTH_STATE_KEY_NAME;
  let row = await findWrappedKey(db, name);

  if (row === undefined) {
    if (options.create !== true) throw new MissingDataKeyError(name);
    const wrapped = await wrapper.wrap(DataKey.generate().exportForWrapping());
    // Another process may have stored one meanwhile; then that one wins and ours is dropped.
    await db
      .insertInto('crypto_keys')
      .values({ name, wrapped_dek: wrapped, kms_key: wrapper.keyName })
      .onConflict((oc) => oc.column('name').doNothing())
      .execute();
    row = await findWrappedKey(db, name);
    if (row === undefined) throw new MissingDataKeyError(name);
  }

  if (row.kms_key !== wrapper.keyName) {
    throw new Error(
      `data key '${name}' is wrapped by ${row.kms_key}, but the configured key is ${wrapper.keyName}`,
    );
  }
  return new DataKey(await wrapper.unwrap(row.wrapped_dek));
}

function findWrappedKey(
  db: Db,
  name: string,
): Promise<{ wrapped_dek: Buffer; kms_key: string } | undefined> {
  return db
    .selectFrom('crypto_keys')
    .select(['wrapped_dek', 'kms_key'])
    .where('name', '=', name)
    .executeTakeFirst();
}
