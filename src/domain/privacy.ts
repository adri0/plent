import type { Db } from '../db/client.ts';

// The privacy commands' deletions (design: "User commands"). Both are hard deletes in one
// transaction. Usage counts (`llm_usage`) are aggregates without personal data and stay.

// "delete our data": the household's plants (with their schedules, events and notes), its
// household-wide notes, every stored message of its chats (with their tool calls), its reminder
// runs and memberships. People left with no household are deleted too. The household and its
// chats stay, reset to `pending`, so the chat can be activated again with a new code.
export async function deleteHouseholdData(db: Db, householdId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const members = await trx
      .selectFrom('memberships')
      .select('person_id')
      .where('household_id', '=', householdId)
      .execute();

    await trx.deleteFrom('plants').where('household_id', '=', householdId).execute();
    await trx.deleteFrom('plant_notes').where('household_id', '=', householdId).execute();
    await trx
      .deleteFrom('messages')
      .where('chat_id', 'in', (eb) =>
        eb.selectFrom('chats').select('id').where('household_id', '=', householdId),
      )
      .execute();
    await trx.deleteFrom('reminder_runs').where('household_id', '=', householdId).execute();
    await trx.deleteFrom('memberships').where('household_id', '=', householdId).execute();
    await trx
      .updateTable('households')
      .set({ status: 'pending', activated_at: null, reminders_paused_at: null })
      .where('id', '=', householdId)
      .execute();

    const ids = members.map((m) => m.person_id);
    if (ids.length > 0) {
      await trx
        .deleteFrom('people')
        .where('id', 'in', ids)
        .where('is_admin', '=', false)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('memberships')
                .select('memberships.person_id')
                .whereRef('memberships.person_id', '=', 'people.id'),
            ),
          ),
        )
        .execute();
    }
  });
}

// "forget me": the person, their identities and memberships everywhere. Care events and notes
// they wrote stay, without the author (the foreign keys set it to null), and the text of the
// messages they sent is cleared, since it's theirs. The admin can't forget themselves this way:
// that would leave the bot without an admin.
export async function forgetPerson(db: Db, personId: string): Promise<'forgotten' | 'admin'> {
  return db.transaction().execute(async (trx) => {
    const person = await trx
      .selectFrom('people')
      .select('is_admin')
      .where('id', '=', personId)
      .executeTakeFirst();
    if (person === undefined) return 'forgotten';
    if (person.is_admin) return 'admin';
    await trx
      .updateTable('messages')
      .set({ body: null })
      .where('sender_person_id', '=', personId)
      .execute();
    await trx.deleteFrom('people').where('id', '=', personId).execute();
    return 'forgotten';
  });
}
