import type { Db } from '../db/client.ts';
import type { IdType } from '../db/schema.ts';
import type { Person } from './households.ts';

// The admin: whoever runs the bot, with commands in their DM (/code, /households, …). Seeded
// once per database by `npm run seed:admin`.

export interface AdminSeed {
  channel: string;
  externalId: string; // e.g. '48600000001@s.whatsapp.net'
  idType: IdType;
  displayName: string;
}

// Marks the person behind this identity as admin, creating them if they're new.
export async function seedAdmin(db: Db, seed: AdminSeed): Promise<Person> {
  return db.transaction().execute(async (trx) => {
    const known = await trx
      .selectFrom('identities')
      .select('person_id')
      .where('channel', '=', seed.channel)
      .where('external_id', '=', seed.externalId)
      .executeTakeFirst();
    if (known !== undefined) {
      return trx
        .updateTable('people')
        .set({ is_admin: true })
        .where('id', '=', known.person_id)
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    const person = await trx
      .insertInto('people')
      .values({ display_name: seed.displayName, is_admin: true })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('identities')
      .values({
        channel: seed.channel,
        external_id: seed.externalId,
        id_type: seed.idType,
        person_id: person.id,
      })
      .execute();
    return person;
  });
}
