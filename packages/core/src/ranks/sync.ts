import {
  DiscordApiError,
  MISSING_ACCESS,
  MISSING_PERMISSIONS,
  UNKNOWN_MEMBER,
  UNKNOWN_ROLE,
} from '../discord/rest.ts';
import type { Logger } from '../log.ts';
import { DRIVER_RANKS, type DriverRank } from './driver-ranks.ts';
import { isRankUp, planRankRoles, rankIndexFor } from './rank.ts';

// Moves one member's rank role to match their points. Implemented by
// DiscordRest; faked in tests.

export interface RoleEditor {
  /** The member's role IDs, or null if they aren't in the server. */
  getMember(guildId: string, userId: string): Promise<{ roles: string[] } | null>;
  addRole(guildId: string, userId: string, roleId: string, auditReason: string): Promise<void>;
  removeRole(guildId: string, userId: string, roleId: string, auditReason: string): Promise<void>;
}

export type RankSyncResult =
  | { status: 'unchanged'; rank: DriverRank }
  /** `rankUp`: above the rank they held (see isRankUp). In a dry run nothing was edited. */
  | { status: 'changed'; from: DriverRank | null; to: DriverRank; rankUp: boolean }
  | { status: 'not-member' }
  /** Discord refused an edit (missing role, permissions, hierarchy). Logged; nothing to retry. */
  | { status: 'failed'; to: DriverRank; problem: string };

export interface RankSyncOptions {
  roles: RoleEditor;
  logger: Logger;
  guildId: string;
  userId: string;
  points: number;
  /** Shown in the server's audit log. */
  auditReason: string;
  /** Work out the change and log it, but edit nothing. */
  dryRun?: boolean;
  /** Awaited before each role edit (rate limiting a backfill). */
  pace?: () => Promise<void>;
  table?: readonly DriverRank[];
}

/**
 * Leaves the member with exactly one rank role: the one their points earn.
 * Adds the new role before removing the old ones, and removes nothing if the
 * add failed, so a refused edit never leaves a driver with no rank at all.
 * Retryable Discord errors (429, 5xx, network) are thrown for the caller's
 * queue to retry; the edits are idempotent.
 */
export async function syncDriverRank(o: RankSyncOptions): Promise<RankSyncResult> {
  const table = o.table ?? DRIVER_RANKS;
  const log = { guildId: o.guildId, userId: o.userId, points: o.points, dryRun: o.dryRun ?? false };

  let member: { roles: string[] } | null;
  try {
    member = await o.roles.getMember(o.guildId, o.userId);
  } catch (err) {
    const problem = refusal(err);
    if (problem === null) throw err;
    o.logger.error('driver rank: could not read member', { ...log, problem });
    return { status: 'failed', to: table[rankIndexFor(o.points, table)]!, problem };
  }
  if (!member) {
    o.logger.info('driver rank: not in the server, skipped', log);
    return { status: 'not-member' };
  }

  const targetIndex = rankIndexFor(o.points, table);
  const to = table[targetIndex]!;
  const plan = planRankRoles(member.roles, targetIndex, table);
  if (!plan.add && plan.remove.length === 0) return { status: 'unchanged', rank: to };

  const from = plan.previousIndex >= 0 ? table[plan.previousIndex]! : null;
  const changeLog = { ...log, from: from?.name ?? null, to: to.name, removing: plan.remove.length };
  if (o.dryRun) {
    o.logger.info('driver rank: would change (dry run)', changeLog);
    return { status: 'changed', from, to, rankUp: isRankUp(plan.previousIndex, targetIndex) };
  }

  const edit = async (kind: 'add' | 'remove', roleId: string): Promise<string | null> => {
    await o.pace?.();
    try {
      if (kind === 'add') await o.roles.addRole(o.guildId, o.userId, roleId, o.auditReason);
      else await o.roles.removeRole(o.guildId, o.userId, roleId, o.auditReason);
      return null;
    } catch (err) {
      const problem = refusal(err);
      if (problem === null) throw err;
      const role = table.find((r) => r.roleId === roleId)?.name ?? roleId;
      o.logger.error(`driver rank: could not ${kind} role`, { ...changeLog, role, roleId, problem });
      return problem;
    }
  };

  if (plan.add) {
    const problem = await edit('add', plan.add);
    if (problem === 'not in the server') return { status: 'not-member' };
    if (problem) return { status: 'failed', to, problem };
  }
  let failed: string | null = null;
  for (const roleId of plan.remove) {
    const problem = await edit('remove', roleId);
    if (problem === 'not in the server') return { status: 'not-member' };
    failed ??= problem;
  }
  if (failed) return { status: 'failed', to, problem: failed };

  o.logger.info('driver rank: changed', changeLog);
  return { status: 'changed', from, to, rankUp: isRankUp(plan.previousIndex, targetIndex) };
}

/** What Discord refused, in words; null for errors worth retrying (or not from Discord). */
function refusal(err: unknown): string | null {
  if (!(err instanceof DiscordApiError) || err.retryable) return null;
  switch (err.code) {
    case UNKNOWN_MEMBER:
      return 'not in the server';
    case UNKNOWN_ROLE:
      return 'the role no longer exists in the server';
    case MISSING_PERMISSIONS:
      return 'missing Manage Roles, or the bot’s role is below the rank roles';
    case MISSING_ACCESS:
      return 'the bot has no access to this server';
    default:
      return `Discord ${err.status}${err.code ? ` (code ${err.code})` : ''}`;
  }
}
