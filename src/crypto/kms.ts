import { KeyManagementServiceClient } from '@google-cloud/kms';

import type { KeyWrapper } from './envelope.ts';

// The parts of the KMS client the wrapper uses, so tests can stand in for it.
export interface KmsClient {
  encrypt(request: {
    name: string;
    plaintext: Buffer;
  }): Promise<[{ ciphertext?: Uint8Array | string | null }, ...unknown[]]>;
  decrypt(request: {
    name: string;
    ciphertext: Buffer;
  }): Promise<[{ plaintext?: Uint8Array | string | null }, ...unknown[]]>;
}

// A Cloud KMS symmetric key as the key-encryption key, with Application Default Credentials.
// `keyName` is the crypto key's resource name, e.g.
// projects/plent-dev/locations/europe-west4/keyRings/plent/cryptoKeys/auth-state-kek. KMS picks
// the right key version when it decrypts, so rotation needs nothing here.
export function kmsKeyWrapper(
  keyName: string,
  client: KmsClient = new KeyManagementServiceClient(),
): KeyWrapper {
  return {
    keyName,
    async wrap(dataKey) {
      const [response] = await client.encrypt({ name: keyName, plaintext: dataKey });
      return toBuffer(response.ciphertext, 'ciphertext');
    },
    async unwrap(wrapped) {
      const [response] = await client.decrypt({ name: keyName, ciphertext: wrapped });
      return toBuffer(response.plaintext, 'plaintext');
    },
  };
}

function toBuffer(value: Uint8Array | string | null | undefined, field: string): Buffer {
  if (value === null || value === undefined || value.length === 0) {
    throw new Error(`KMS returned no ${field}`);
  }
  return typeof value === 'string' ? Buffer.from(value, 'base64') : Buffer.from(value);
}
