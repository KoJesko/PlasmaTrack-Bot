import type { PlayerProfile } from '../api/schemas.ts';
import { DRIVER_RANKS, type DriverRank } from './driver-ranks.ts';

// Pure rank logic: which rank a points total earns, and which role edits move a
// member there. No I/O; see ./sync.ts for the Discord side.

export interface RankStanding {
  /** Position in the table, 0 = first rank. */
  index: number;
  rank: DriverRank;
  /** null at the top rank. */
  next: DriverRank | null;
  /** Points still needed for `next`, rounded to 2 decimals; null at the top rank. */
  remaining: number | null;
}

/** Points are decimals (7.2 + 39.7 is 46.900000000000006 in floating point). */
export function roundPoints(points: number): number {
  return Math.round(points * 100) / 100;
}

/**
 * The index of the highest rank whose threshold `points` has reached. Anything
 * below the first threshold (or not a number) holds the first rank: it is the floor.
 */
export function rankIndexFor(points: number, table: readonly DriverRank[] = DRIVER_RANKS): number {
  if (!Number.isFinite(points)) return 0;
  let index = 0;
  for (let i = 1; i < table.length; i++) {
    if (points >= table[i]!.points) index = i;
    else break;
  }
  return index;
}

export function rankFor(points: number, table: readonly DriverRank[] = DRIVER_RANKS): RankStanding {
  const index = rankIndexFor(points, table);
  const next = table[index + 1] ?? null;
  return {
    index,
    rank: table[index]!,
    next,
    remaining: next ? roundPoints(Math.max(0, next.points - points)) : null,
  };
}

/** A linked player's rank points: ETS2 + ATS (valid and approved jobs; the server's totals). */
export function totalPoints(profile: Extract<PlayerProfile, { linked: true }>): number {
  return roundPoints(profile.stats.ets2.points + profile.stats.ats.points);
}

export interface RolePlan {
  /** Highest-ranked rank role the member holds now (table order), or -1 for none. */
  previousIndex: number;
  /** The rank role to add, or null if they already have it. */
  add: string | null;
  /** Every other rank role they hold. */
  remove: string[];
}

/** The edits that leave the member with exactly the target rank's role. */
export function planRankRoles(heldRoleIds: readonly string[], targetIndex: number, table: readonly DriverRank[] = DRIVER_RANKS): RolePlan {
  const held = new Set(heldRoleIds);
  const target = table[targetIndex]!.roleId;
  let previousIndex = -1;
  table.forEach((r, i) => {
    if (held.has(r.roleId)) previousIndex = i;
  });
  return {
    previousIndex,
    add: held.has(target) ? null : target,
    remove: table.filter((r) => r.roleId !== target && held.has(r.roleId)).map((r) => r.roleId),
  };
}

/**
 * Worth announcing: a move above the rank they held. A driver with no rank role
 * yet counts as holding the first rank, so a new driver getting the first rank,
 * or a moderator's backfill, is not a "rank up".
 */
export function isRankUp(previousIndex: number, targetIndex: number): boolean {
  return targetIndex > Math.max(previousIndex, 0);
}

/** Problems with a rank table; empty if it is usable. Checked by a test. */
export function rankTableProblems(table: readonly DriverRank[]): string[] {
  const problems: string[] = [];
  if (table.length === 0) return ['the table is empty'];
  if (table[0]!.points !== 0) problems.push('the first rank must start at 0 points');
  const ids = new Set<string>();
  table.forEach((r, i) => {
    if (!/^\d{17,20}$/.test(r.roleId)) problems.push(`${r.name}: role ID is not a Discord ID`);
    if (ids.has(r.roleId)) problems.push(`${r.name}: role ID used twice`);
    ids.add(r.roleId);
    if (i > 0 && !(r.points > table[i - 1]!.points)) problems.push(`${r.name}: threshold must be above ${table[i - 1]!.name}'s`);
  });
  return problems;
}
