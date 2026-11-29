import { sql } from 'kysely';

import type { Db } from '../db/client.ts';
import { createCode } from '../domain/activation.ts';
import { localDate } from '../domain/dates.ts';
import type { AdminCommand } from './commands.ts';

// The admin's commands, answered in their DM. Household ids are shown as their first eight
// characters, and /deactivate takes such a prefix.

export interface Health {
  whatsappConnected: boolean;
  queued: number; // triggers queued or running in this process
  startedAt: Date;
}

export interface AdminReply {
  text: string;
  // What's stored as the reply's body, when the text mustn't be: a new code is stored only
  // as its hash.
  storedText?: string;
}

export const ADMIN_HELP = [
  '/code: a new activation code (valid 7 days, single use)',
  '/households: every household and its state',
  '/deactivate <id>: switch a household off (id or its first characters)',
  '/usage: model use today, per household',
  '/health: connection and queue',
].join('\n');

export async function runAdminCommand(
  db: Db,
  command: AdminCommand,
  context: { adminId: string; now: Temporal.Instant; health: () => Promise<Health> },
): Promise<AdminReply> {
  switch (command.name) {
    case 'code': {
      const { code, expiresAt } = await createCode(
        db,
        context.adminId,
        new Date(context.now.epochMilliseconds),
      );
      const until = expiresAt.toISOString().slice(0, 10);
      return {
        text: `New code: ${code}\nValid until ${until}, once.`,
        storedText: `New code: [not stored]\nValid until ${until}, once.`,
      };
    }
    case 'households':
      return { text: await householdList(db) };
    case 'deactivate':
      return { text: await deactivate(db, command.householdId) };
    case 'usage':
      return { text: await usageToday(db, context.now) };
    case 'health': {
      const health = await context.health();
      const up = Math.round((context.now.epochMilliseconds - health.startedAt.getTime()) / 60_000);
      return {
        text: [
          `WhatsApp: ${health.whatsappConnected ? 'connected' : 'NOT connected'}`,
          `Queue: ${String(health.queued)}`,
          `Up: ${String(up)} min`,
        ].join('\n'),
      };
    }
    case 'help':
      return { text: ADMIN_HELP };
    case 'unknown':
      return { text: `Unknown command ${command.given}.\n${ADMIN_HELP}` };
  }
}

async function householdList(db: Db): Promise<string> {
  const rows = await db
    .selectFrom('households')
    .leftJoin('chats', 'chats.household_id', 'households.id')
    .select([
      'households.id as id',
      'households.status as status',
      'households.timezone as timezone',
      'chats.kind as kind',
      (eb) =>
        eb
          .selectFrom('plants')
          .select((p) => p.fn.countAll<string>().as('n'))
          .whereRef('plants.household_id', '=', 'households.id')
          .where('plants.status', '=', 'active')
          .as('plants'),
      (eb) =>
        eb
          .selectFrom('memberships')
          .select((m) => m.fn.countAll<string>().as('n'))
          .whereRef('memberships.household_id', '=', 'households.id')
          .as('members'),
    ])
    .orderBy('households.created_at')
    .execute();
  if (rows.length === 0) return 'No households yet.';
  return rows
    .map(
      (r) =>
        `${r.id.slice(0, 8)} ${r.status} ${r.kind ?? '?'}, ${String(r.members ?? 0)} people, ` +
        `${String(r.plants ?? 0)} plants, ${r.timezone}`,
    )
    .join('\n');
}

async function deactivate(db: Db, idOrPrefix: string): Promise<string> {
  const prefix = idOrPrefix.toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(prefix))
    return 'Give a household id, or at least its first 4 characters.';
  const matches = await db
    .selectFrom('households')
    .select(['id', 'status'])
    .where(sql<string>`households.id::text`, 'like', `${prefix}%`)
    .execute();
  if (matches.length === 0) return `No household ${idOrPrefix}.`;
  if (matches.length > 1)
    return `${idOrPrefix} matches ${String(matches.length)} households; give more characters.`;
  const [match] = matches;
  if (match === undefined) return `No household ${idOrPrefix}.`;
  if (match.status === 'deactivated') return `${match.id.slice(0, 8)} is already deactivated.`;
  await db
    .updateTable('households')
    .set({ status: 'deactivated' })
    .where('id', '=', match.id)
    .execute();
  return `${match.id.slice(0, 8)} deactivated (was ${match.status}).`;
}

async function usageToday(db: Db, now: Temporal.Instant): Promise<string> {
  const households = await db
    .selectFrom('households')
    .select(['id', 'timezone', 'daily_llm_cap'])
    .where('status', '=', 'active')
    .execute();
  const lines: string[] = [];
  for (const h of households) {
    const day = localDate(h.timezone, now);
    const usage = await db
      .selectFrom('llm_usage')
      .selectAll()
      .where('household_id', '=', h.id)
      .where('day', '=', day)
      .executeTakeFirst();
    if (usage === undefined) continue;
    lines.push(
      `${h.id.slice(0, 8)} ${String(usage.requests)}/${String(h.daily_llm_cap)} requests, ` +
        `${String(usage.input_tokens)} in, ${String(usage.output_tokens)} out`,
    );
  }
  return lines.length === 0 ? 'No model use today.' : lines.join('\n');
}
