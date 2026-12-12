import { ApiError, type PlasmaTrackApi } from '../api/client.ts';
import type { Game } from '../api/schemas.ts';
import { DiscordApiError, type OutgoingMessage } from '../discord/rest.ts';
import type { ConsumerDeps } from '../interactions/tasks.ts';
import type { ProcessResult, QueueMessage } from '../interactions/types.ts';
import type { Logger } from '../log.ts';
import type { DriverRank } from './driver-ranks.ts';
import { totalPoints } from './rank.ts';
import { syncDriverRank, type RankSyncResult } from './sync.ts';

// Queue-side driver rank work:
// - rank-sync: one player, after a job.scored webhook;
// - rank-backfill: every player on the backend's leaderboards, a page per
//   queue message, for /ranks sync.

/** A Discord server that keeps driver rank roles. */
export interface RankGuild {
  guildId: string;
  /** Rank-up messages go here; none when unset. */
  rankChannel?: string;
  /** A backfill's summary goes here; logs only when unset. */
  reviewChannel?: string;
}

export interface RankTally {
  checked: number;
  changed: number;
  unchanged: number;
  notMember: number;
  notLinked: number;
  failed: number;
}

/** A backfill in progress; travels through the queue (JSON only). */
export interface RankBackfillRun {
  /** The interaction that started it (log correlation). */
  id: string;
  backend: string;
  guildId: string;
  dryRun: boolean;
  requestedBy: string;
  game: Game;
  cursor: string | null;
  tally: RankTally;
  /** The first changes, for the summary post (the logs have every one). */
  samples: string[];
}

type RankDeps = Pick<ConsumerDeps, 'roles' | 'rankGuilds' | 'backends' | 'discord' | 'logger' | 'queue' | 'dedupe' | 'sleep'>;

/** Players per backfill message: a page of the leaderboard. */
export const BACKFILL_PAGE_SIZE = 20;
/** Between role edits in a backfill; Discord limits member edits per server. */
export const BACKFILL_EDIT_GAP_MS = 1000;
/** One backfill (not dry run) per server at a time; the lock expires if a run dies. */
export const BACKFILL_LOCK_TTL_S = 3 * 3600;
const MAX_SAMPLES = 15;
const GAMES: Game[] = ['ets2', 'ats'];

export const backfillLockKey = (guildId: string) => `rankrun:${guildId}`;
export const emptyTally = (): RankTally => ({ checked: 0, changed: 0, unchanged: 0, notMember: 0, notLinked: 0, failed: 0 });

const SNOWFLAKE = /^\d{17,20}$/;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function processRankSync(msg: Extract<QueueMessage, { type: 'rank-sync' }>, deps: RankDeps): Promise<ProcessResult> {
  const guilds = deps.rankGuilds(msg.backend);
  const log = { backend: msg.backend, userId: msg.userId, source: msg.source };
  if (guilds.length === 0 || !SNOWFLAKE.test(msg.userId)) return { status: 'done' };
  const api = deps.backends.byName(msg.backend);
  if (!api) return { status: 'dropped', reason: 'backend not connected' };

  try {
    const points = await playerPoints(api, msg.userId);
    if (points === null) {
      // Not linked (any more): leave their roles alone rather than guess.
      deps.logger.info('driver rank: player not linked, skipped', log);
      return { status: 'done' };
    }
    for (const g of guilds) {
      const result = await syncDriverRank({
        roles: deps.roles,
        logger: deps.logger,
        guildId: g.guildId,
        userId: msg.userId,
        points,
        auditReason: `PlasmaTrack driver rank (${points} points)`,
      });
      if (result.status === 'changed' && result.rankUp && g.rankChannel) {
        await announceRankUp(deps, g.rankChannel, msg.userId, result.to, points);
      }
    }
    return { status: 'done' };
  } catch (err) {
    return retryLater(err, deps.logger, log);
  }
}

/** Best effort: a rank-up post that fails is logged, never retried (the role is already right). */
async function announceRankUp(deps: RankDeps, channelId: string, userId: string, rank: DriverRank, points: number): Promise<void> {
  try {
    await deps.discord.postChannelMessage(channelId, rankUpMessage(userId, rank, points));
  } catch (err) {
    deps.logger.warn('driver rank: rank-up message failed', { channelId, userId, rank: rank.name, err });
  }
}

export function rankUpMessage(userId: string, rank: DriverRank, points: number): OutgoingMessage {
  return {
    content: `🚚 <@${userId}> is now a **${rank.name}** with ${points} points. Congratulations!`,
    // Ping the driver, nobody else.
    allowed_mentions: { users: [userId] },
  };
}

export async function processRankBackfill(msg: Extract<QueueMessage, { type: 'rank-backfill' }>, deps: RankDeps): Promise<ProcessResult> {
  const run = msg.run;
  const log = { runId: run.id, backend: run.backend, guildId: run.guildId, game: run.game, dryRun: run.dryRun };
  const api = deps.backends.byName(run.backend);
  if (!api) {
    await finishBackfill(run, deps, 'the PlasmaTrack server is not connected');
    return { status: 'dropped', reason: 'backend not connected' };
  }
  const sleep = deps.sleep ?? defaultSleep;
  // Changes are counted into a copy: a retried page starts again from the tally it was sent with.
  const tally = { ...run.tally };
  const samples = [...run.samples];

  try {
    const page = await api.getLeaderboard(run.game, { period: 'all', division: 'all', sort: 'points', limit: BACKFILL_PAGE_SIZE, ...(run.cursor ? { cursor: run.cursor } : {}) });
    for (const entry of page.items) {
      const userId = entry.discord_user_id;
      if (!SNOWFLAKE.test(userId)) continue;
      const profile = await api.getPlayer(userId);
      if (!profile.linked) {
        tally.notLinked++;
        continue;
      }
      // Drivers with ETS2 jobs were handled on the ETS2 leaderboard already.
      if (run.game === 'ats' && profile.stats.ets2.job_count > 0) continue;
      const points = totalPoints(profile);
      tally.checked++;
      const result = await syncDriverRank({
        roles: deps.roles,
        logger: deps.logger,
        guildId: run.guildId,
        userId,
        points,
        dryRun: run.dryRun,
        auditReason: `PlasmaTrack rank backfill by ${run.requestedBy} (${points} points)`,
        pace: () => sleep(BACKFILL_EDIT_GAP_MS),
      });
      count(tally, result);
      if ((result.status === 'changed' || result.status === 'failed') && samples.length < MAX_SAMPLES) samples.push(sampleLine(userId, result));
    }

    const nextGame = GAMES[GAMES.indexOf(run.game) + 1];
    const next: RankBackfillRun | null = page.next_cursor
      ? { ...run, cursor: page.next_cursor, tally, samples }
      : nextGame
        ? { ...run, game: nextGame, cursor: null, tally, samples }
        : null;
    deps.logger.info('driver rank backfill: page done', { ...log, ...tally, more: next !== null });
    if (next) await deps.queue.send({ type: 'rank-backfill', run: next });
    else await finishBackfill({ ...run, tally, samples }, deps, null);
    return { status: 'done' };
  } catch (err) {
    if (err instanceof ApiError && !err.retryable) {
      deps.logger.error('driver rank backfill stopped', { ...log, err });
      await finishBackfill({ ...run, tally, samples }, deps, `the PlasmaTrack server refused a request (${err.code})`);
      return { status: 'done' };
    }
    return retryLater(err, deps.logger, log);
  }
}

function count(tally: RankTally, result: RankSyncResult): void {
  if (result.status === 'changed') tally.changed++;
  else if (result.status === 'unchanged') tally.unchanged++;
  else if (result.status === 'not-member') tally.notMember++;
  else tally.failed++;
}

function sampleLine(userId: string, result: RankSyncResult): string {
  if (result.status === 'changed') return `<@${userId}>: ${result.from?.name ?? 'no rank'} → ${result.to.name}`;
  if (result.status === 'failed') return `<@${userId}>: could not set ${result.to.name}: ${result.problem}`;
  return `<@${userId}>`;
}

/** Logs the summary, posts it to the review channel, and frees the server for the next run. */
async function finishBackfill(run: RankBackfillRun, deps: RankDeps, stoppedBy: string | null): Promise<void> {
  const t = run.tally;
  deps.logger.info('driver rank backfill finished', { runId: run.id, guildId: run.guildId, dryRun: run.dryRun, stoppedBy, ...t });
  if (!run.dryRun) await deps.dedupe.release(backfillLockKey(run.guildId));
  const channel = deps.rankGuilds(run.backend).find((g) => g.guildId === run.guildId)?.reviewChannel;
  if (!channel) return;
  const verb = run.dryRun ? 'would change' : 'changed';
  const lines = [
    `**Driver rank ${run.dryRun ? 'dry run' : 'backfill'}** (by <@${run.requestedBy}>)${stoppedBy ? `: stopped early, ${stoppedBy}` : ': done'}`,
    `${t.checked} drivers checked · ${t.changed} ${verb} · ${t.unchanged} already right · ${t.notMember} not in this server · ${t.failed} failed${t.notLinked ? ` · ${t.notLinked} not linked` : ''}`,
    ...run.samples,
    t.changed + t.failed > run.samples.length ? '…the logs have the rest.' : null,
    t.failed > 0 ? 'Failures are usually the bot’s role sitting below the rank roles, or a missing Manage Roles permission.' : null,
  ].filter((l): l is string => l !== null);
  try {
    await deps.discord.postChannelMessage(channel, { content: lines.join('\n').slice(0, 2000) });
  } catch (err) {
    deps.logger.warn('driver rank backfill: summary post failed', { runId: run.id, err });
  }
}

/** A linked player's rank points, or null if not linked. */
async function playerPoints(api: PlasmaTrackApi, userId: string): Promise<number | null> {
  const profile = await api.getPlayer(userId);
  return profile.linked ? totalPoints(profile) : null;
}

function retryLater(err: unknown, logger: Logger, log: Record<string, unknown>): ProcessResult {
  if ((err instanceof DiscordApiError || err instanceof ApiError) && err.retryable) {
    return { status: 'retry', delaySeconds: Math.max(1, Math.ceil(err.retryAfterSeconds ?? 5)) };
  }
  logger.error('driver rank work failed', { ...log, err });
  // A permanent API refusal (or a bug) won't change on retry.
  return { status: 'dropped', reason: 'driver rank work failed' };
}

