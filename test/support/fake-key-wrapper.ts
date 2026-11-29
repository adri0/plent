import { DataKey, type KeyWrapper } from '../../src/crypto/envelope.ts';

// Stands in for KMS: wraps data keys with an in-memory key that "never leaves" this object.
export class FakeKeyWrapper implements KeyWrapper {
  readonly keyName: string;
  wrapCalls = 0;
  unwrapCalls = 0;
  readonly #kek = DataKey.generate();

  constructor(keyName = 'projects/test/locations/eu/keyRings/plent/cryptoKeys/auth-state-kek') {
    this.keyName = keyName;
  }

  wrap(dataKey: Buffer): Promise<Buffer> {
    this.wrapCalls++;
    return Promise.resolve(this.#kek.encrypt(dataKey, this.keyName));
  }

  unwrap(wrapped: Buffer): Promise<Buffer> {
    this.unwrapCalls++;
    return Promise.resolve(this.#kek.decrypt(wrapped, this.keyName));
  }
}
