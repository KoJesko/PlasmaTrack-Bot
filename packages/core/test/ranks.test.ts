import type { APIInteraction } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';
import { PlasmaTrackApi } from '../src/api/client.ts';
import { tasks } from '../src/commands/index.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { handleInteraction } from '../src/interactions/router.ts';
import { processQueueMessage } from '../src/interactions/tasks.ts';
import type { QueueMessage } from '../src/interactions/types.ts';
import { DRIVER_RANKS } from '../src/ranks/driver-ranks.ts';
import { backfillLockKey } from '../src/ranks/process.ts';
import { isRankUp, planRankRoles, rankFor, rankIndexFor, rankTableProblems, roundPoints } from '../src/ranks/rank.ts';
import { syncDriverRank } from '../src/ranks/sync.ts';
import { captureLogger, commandInteraction, FakeClock, FakeRoles, GUILD_ID, MOD_ROLE, routerDeps, taskDeps } from './helpers.ts';
import { ADMIN_ID, BASE_URL, BOT_TOKEN, MockPlasmaTrackServer, OTHER_ID, PLAYER_ID } from './mock-api.ts';

const role = (name: string) => DRIVER_RANKS.find((r) => r.name === name)!.roleId;
const nameAt = (points: number) => rankFor(points).rank.name;

describe('rank table', () => {
  it('is usable: starts at 0, thresholds strictly rise, role IDs unique', () => {
    expect(rankTableProblems(DRIVER_RANKS)).toEqual([]);
    expect(DRIVER_RANKS).toHaveLength(30);
  });

  it('keeps the table order, not role ID order (Epic and Legendary are out of numeric order)', () => {
    const epic = DRIVER_RANKS.findIndex((r) => r.name === 'Epic Driver');
    const legendary = DRIVER_RANKS.findIndex((r) => r.name === 'Legendary Driver');
    expect(legendary).toBe(epic + 1);
    expect(BigInt(role('Legendary Driver')) > BigInt(role('Epic Driver'))).toBe(true);
    expect(nameAt(15000)).toBe('Epic Driver');
    expect(nameAt(16500)).toBe('Legendary Driver');
  });

  it('catches a broken table', () => {
    const broken = [
      { name: 'A', points: 10, roleId: '1581401645009600604' },
      { name: 'B', points: 10, roleId: '1581401645009600604' },
    ];
    expect(rankTableProblems(broken)).toEqual([
      'the first rank must start at 0 points',
      'B: role ID used twice',
      'B: threshold must be above A\'s',
    ]);
  });
});

describe('threshold lookup', () => {
  it('0 points is the first rank', () => {
    expect(nameAt(0)).toBe('Learner Driver');
  });

  it('49.99 is still below the second threshold', () => {
    expect(nameAt(49.99)).toBe('Learner Driver');
    expect(rankFor(49.99).remaining).toBe(0.01);
  });

  it('50 reaches the second rank', () => {
    expect(nameAt(50)).toBe('Probationary Driver');
  });

  it('every exact threshold reaches its own rank, and just below it the one before', () => {
    DRIVER_RANKS.forEach((r, i) => {
      expect(rankIndexFor(r.points)).toBe(i);
      if (i > 0) expect(rankIndexFor(r.points - 0.01)).toBe(i - 1);
    });
  });

  it('between ranks holds the lower one', () => {
    expect(nameAt(151)).toBe('Graduated Driver');
    expect(nameAt(2699.5)).toBe('Experienced Driver');
    expect(nameAt(9000)).toBe('Distinguished Driver');
    const standing = rankFor(9000);
    expect(standing.next!.name).toBe('Champion Driver');
    expect(standing.remaining).toBe(850);
  });

  it('31250 is the top rank, with nothing next', () => {
    expect(rankFor(31250)).toMatchObject({ index: 29, rank: { name: 'Ultra Mythical Driver' }, next: null, remaining: null });
  });

  it('above 31250 stays the top rank', () => {
    expect(nameAt(31250.01)).toBe('Ultra Mythical Driver');
    expect(nameAt(1_000_000)).toBe('Ultra Mythical Driver');
  });

  it('negative or missing totals hold the first rank', () => {
    expect(nameAt(-5)).toBe('Learner Driver');
    expect(nameAt(Number.NaN)).toBe('Learner Driver');
  });

  it('sums of decimal points are rounded before comparing', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(roundPoints(0.1 + 0.2)).toBe(0.3);
    expect(nameAt(roundPoints(29.99 + 20.01))).toBe('Probationary Driver');
  });
});

describe('planRankRoles and isRankUp', () => {
  it('adds the target and removes every other rank role, ignoring other roles', () => {
    const held = ['999999999999999999', role('Learner Driver'), role('Novice Driver')];
    expect(planRankRoles(held, 1)).toEqual({ previousIndex: 3, add: role('Probationary Driver'), remove: [role('Learner Driver'), role('Novice Driver')] });
  });

  it('nothing to do when the member already has exactly the right role', () => {
    expect(planRankRoles([role('Novice Driver')], 3)).toEqual({ previousIndex: 3, add: null, remove: [] });
  });

  it('a first role or a move down is not a rank up', () => {
    expect(isRankUp(-1, 0)).toBe(false);
    expect(isRankUp(-1, 4)).toBe(true);
    expect(isRankUp(5, 4)).toBe(false);
    expect(isRankUp(4, 5)).toBe(true);
  });
});

describe('syncDriverRank', () => {
  const USER = '400000000000000004';
  function sync(roles: FakeRoles, points: number, extra: { dryRun?: boolean } = {}) {
    const { logger, lines } = captureLogger();
    const result = syncDriverRank({ roles, logger, guildId: GUILD_ID, userId: USER, points, auditReason: 'test', ...extra });
    return { result, lines };
  }

  it('ranks up: adds the new role, then removes the old one', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, [role('Learner Driver')]);
    const { result, lines } = sync(roles, 160);
    expect(await result).toMatchObject({ status: 'changed', from: { name: 'Learner Driver' }, to: { name: 'Graduated Driver' }, rankUp: true });
    expect(roles.edits.map((e) => e.op)).toEqual(['add', 'remove']);
    expect(roles.rolesOf(GUILD_ID, USER)).toEqual([role('Graduated Driver')]);
    expect(lines.some((l) => l.line.includes('driver rank: changed'))).toBe(true);
  });

  it('demotes when points dropped, through the same sync', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, [role('Novice Driver')]);
    expect(await sync(roles, 120).result).toMatchObject({ status: 'changed', to: { name: 'Probationary Driver' }, rankUp: false });
    expect(roles.rolesOf(GUILD_ID, USER)).toEqual([role('Probationary Driver')]);
  });

  it('collapses several rank roles into one', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, [role('Learner Driver'), role('Elite Driver'), role('Novice Driver')]);
    await sync(roles, 320).result;
    expect(roles.rolesOf(GUILD_ID, USER)).toEqual([role('Novice Driver')]);
  });

  it('edits nothing when the role is already right', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, [role('Novice Driver')]);
    expect(await sync(roles, 499).result).toMatchObject({ status: 'unchanged' });
    expect(roles.edits).toEqual([]);
  });

  it('a dry run reports the change but edits nothing', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, []);
    const { result, lines } = sync(roles, 600, { dryRun: true });
    expect(await result).toMatchObject({ status: 'changed', from: null, to: { name: 'Intern Driver' } });
    expect(roles.edits).toEqual([]);
    expect(lines.some((l) => l.line.includes('would change (dry run)'))).toBe(true);
  });

  it('a member who left the server is skipped', async () => {
    expect(await sync(new FakeRoles(), 600).result).toEqual({ status: 'not-member' });
  });

  it('a role above the bot: logs, keeps the old rank, does not throw', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, [role('Heroic Driver')]);
    roles.aboveBot.add(role('Epic Driver'));
    const { result, lines } = sync(roles, 15000);
    expect(await result).toMatchObject({ status: 'failed', to: { name: 'Epic Driver' }, problem: expect.stringContaining('below the rank roles') });
    expect(roles.rolesOf(GUILD_ID, USER)).toEqual([role('Heroic Driver')]);
    expect(lines.some((l) => l.level === 'error' && l.line.includes('Epic Driver'))).toBe(true);
  });

  it('a role deleted from the server: logs and carries on', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, []);
    roles.missingRoles.add(role('Learner Driver'));
    expect(await sync(roles, 0).result).toMatchObject({ status: 'failed', problem: 'the role no longer exists in the server' });
  });

  it('throws Discord rate limits for the queue to retry', async () => {
    const roles = new FakeRoles();
    roles.set(GUILD_ID, USER, []);
    roles.failNext = new DiscordApiError(429, undefined, 3, 'rate limited');
    await expect(sync(roles, 0).result).rejects.toThrow('rate limited');
  });
});

// ---------------------------------------------------------------------------
// End to end: webhook, /rank, /ranks sync, against the contract mock.

const RANK_CHANNEL = '810000000000000081';
const REVIEW_CHANNEL = '820000000000000082';
const sub = (name: string, options: unknown[] = []) => ({ name, type: 1, options });

function setup(opts: { ranks?: boolean } = {}) {
  const server = new MockPlasmaTrackServer();
  const t = taskDeps();
  t.backend.api = new PlasmaTrackApi({ baseUrl: BASE_URL, token: BOT_TOKEN, fetch: server.fetch });
  if (opts.ranks !== false) t.rankGuilds.push({ guildId: GUILD_ID, rankChannel: RANK_CHANNEL, reviewChannel: REVIEW_CHANNEL });

  /** Runs everything queued, like the queue consumer, until nothing is left. */
  async function drain() {
    for (let m = t.queue.take(); m.length > 0; m = t.queue.take()) {
      for (const msg of m) await processQueueMessage(msg, tasks, t.deps);
    }
  }
  async function run(interaction: APIInteraction) {
    const { deps, queue } = routerDeps({ clock: t.clock as FakeClock });
    await handleInteraction(interaction, deps);
    for (const m of queue.take()) await processQueueMessage(m as QueueMessage, tasks, t.deps);
    return t.discord.calls.filter((c) => c.op === 'edit').at(-1)?.message as { content?: string; embeds?: { title?: string; description?: string; fields?: { name: string; value: string }[] }[] };
  }
  return { server, run, drain, ...t };
}

const scored = (userId: string) =>
  ({
    type: 'webhook',
    backend: 'production',
    chunk: 0,
    event: {
      event_id: `evt_${userId}`,
      type: 'job.scored',
      occurred_at: '2026-12-12T10:00:00.000Z',
      payload_version: 1,
      data: {
        job_id: 'R3VW5T6Y',
        game: 'ets2',
        job_version: 5,
        player: { user_id: 'usr_x', discord_user_id: userId, display_name: 'KoJesko' },
        outcome: 'approved',
        previous_outcome: 'pending_review',
        points: 90.3,
        held_points: null,
      },
    },
  }) as const satisfies QueueMessage;

describe('job.scored → rank role', () => {
  it('approval ranks the driver up and announces it, pinging only them', async () => {
    const { server, deps, queue, drain, roles, discord } = setup();
    // The approval on the server: 7.0 (ETS2, valid) + 90.3 (approved) = 97.3 points.
    server.jobs.get('R3VW5T6Y')!.outcome = 'approved';
    server.jobs.get('R3VW5T6Y')!.points = 90.3;
    roles.set(GUILD_ID, PLAYER_ID, [role('Learner Driver')]);

    await processQueueMessage(scored(PLAYER_ID), tasks, deps);
    expect(queue.items.map((i) => i.item.type)).toEqual(['rank-sync']);
    await drain();

    expect(roles.rolesOf(GUILD_ID, PLAYER_ID)).toEqual([role('Probationary Driver')]);
    expect(roles.edits[0]!.reason).toBe('PlasmaTrack driver rank (97.3 points)');
    const post = discord.calls.find((c) => c.op === 'post' && c.target === RANK_CHANNEL);
    expect(post?.message).toMatchObject({ content: expect.stringContaining('**Probationary Driver** with 97.3 points'), allowed_mentions: { users: [PLAYER_ID] } });
  });

  it('a rejection after approval demotes, without an announcement', async () => {
    const { deps, drain, roles, discord } = setup();
    roles.set(GUILD_ID, PLAYER_ID, [role('Probationary Driver')]); // the server now says 7.0 points
    await processQueueMessage(scored(PLAYER_ID), tasks, deps);
    await drain();
    expect(roles.rolesOf(GUILD_ID, PLAYER_ID)).toEqual([role('Learner Driver')]);
    expect(discord.calls.some((c) => c.target === RANK_CHANNEL)).toBe(false);
  });

  it('nothing is queued where no server has driver ranks on', async () => {
    const { deps, queue } = setup({ ranks: false });
    await processQueueMessage(scored(PLAYER_ID), tasks, deps);
    expect(queue.items).toEqual([]);
  });

  it('a refused role edit is logged and the message still completes', async () => {
    const { deps, queue, roles, lines } = setup();
    roles.set(GUILD_ID, PLAYER_ID, []);
    roles.aboveBot.add(role('Learner Driver'));
    await processQueueMessage(scored(PLAYER_ID), tasks, deps);
    const [msg] = queue.take();
    expect(await processQueueMessage(msg!, tasks, deps)).toEqual({ status: 'done' });
    expect(lines.some((l) => l.level === 'error' && l.line.includes('could not add role'))).toBe(true);
  });

  it('a Discord rate limit retries the rank sync after its retry-after', async () => {
    const { deps, roles } = setup();
    roles.set(GUILD_ID, PLAYER_ID, []);
    roles.failNext = new DiscordApiError(429, undefined, 7, 'rate limited');
    const result = await processQueueMessage({ type: 'rank-sync', backend: 'production', userId: PLAYER_ID, source: 'test' }, tasks, deps);
    expect(result).toEqual({ status: 'retry', delaySeconds: 7 });
  });
});

describe('/rank', () => {
  it('shows rank, points per game, the next rank and what is left', async () => {
    const { run } = setup();
    const sent = await run(commandInteraction('rank', { user: PLAYER_ID }));
    const embed = sent.embeds![0]!;
    expect(embed.title).toBe('Learner Driver');
    expect(embed.description).toContain('rank 1 of 30');
    expect(embed.fields![0]!.value).toBe('**7** (ETS2 7 · ATS 0)');
    expect(embed.fields![1]!.value).toBe('**Probationary Driver** at 50 points: **43** to go');
  });

  it('looks up someone else, and says so when they are not linked', async () => {
    const { run } = setup();
    const sent = await run(commandInteraction('rank', { user: PLAYER_ID, options: [{ name: 'user', type: 6, value: OTHER_ID }] }));
    expect(sent.content).toBe(`<@${OTHER_ID}> hasn’t linked PlasmaTrack.`);
  });
});

describe('/ranks sync', () => {
  function withDrivers() {
    const s = setup();
    s.server.addPlayer(OTHER_ID, 'Other');
    // ATS only: 160 points → Graduated Driver.
    s.server.addJob({ job_id: 'ATSJOB01', game: 'ats', owner: OTHER_ID, outcome: 'valid', points: 160, scored_points: 160, world_km: 300, game_km: 6000 });
    s.roles.set(GUILD_ID, PLAYER_ID, []);
    s.roles.set(GUILD_ID, OTHER_ID, [role('Learner Driver')]);
    return s;
  }
  const mod = (dryRun: boolean) =>
    commandInteraction('ranks', { user: ADMIN_ID, roles: [MOD_ROLE], options: [sub('sync', [{ name: 'dry_run', type: 5, value: dryRun }])] });

  it('dry run: reports what would change, edits nothing', async () => {
    const { run, drain, roles, discord } = withDrivers();
    const reply = await run(mod(true));
    expect(reply.content).toContain('Started a dry run');
    await drain();
    expect(roles.edits).toEqual([]);
    const summary = discord.calls.find((c) => c.op === 'post' && c.target === REVIEW_CHANNEL)!.message as { content: string };
    expect(summary.content).toContain('2 drivers checked · 2 would change');
    expect(summary.content).toContain(`<@${OTHER_ID}>: Learner Driver → Graduated Driver`);
  });

  it('for real: sets every driver once (both games), paced, then frees the lock', async () => {
    const { run, drain, roles, sleeps, dedupe, discord } = withDrivers();
    await run(mod(false));
    await drain();
    expect(roles.rolesOf(GUILD_ID, PLAYER_ID)).toEqual([role('Learner Driver')]);
    expect(roles.rolesOf(GUILD_ID, OTHER_ID)).toEqual([role('Graduated Driver')]);
    expect(sleeps.length).toBe(roles.edits.length);
    expect(roles.edits.every((e) => e.reason.startsWith(`PlasmaTrack rank backfill by ${ADMIN_ID}`))).toBe(true);
    const summary = discord.calls.find((c) => c.op === 'post' && c.target === REVIEW_CHANNEL)!.message as { content: string };
    expect(summary.content).toContain('2 drivers checked · 2 changed');
    // Free again: a new claim succeeds.
    expect(await dedupe.claim(backfillLockKey(GUILD_ID), 60)).toBe(true);
    // A backfill never announces rank-ups.
    expect(discord.calls.some((c) => c.target === RANK_CHANNEL)).toBe(false);
  });

  it('refuses a second run while one is going', async () => {
    const { run, dedupe } = withDrivers();
    await dedupe.claim(backfillLockKey(GUILD_ID), 60);
    expect((await run(mod(false))).content).toContain('already running');
  });

  it('needs driver ranks turned on in the server', async () => {
    const { run } = setup({ ranks: false });
    expect((await run(mod(true))).content).toContain('aren’t turned on');
  });

  it('needs a PlasmaTrack admin, not only the Discord moderator role', async () => {
    const { run, queue } = withDrivers();
    const reply = await run(commandInteraction('ranks', { user: PLAYER_ID, roles: [MOD_ROLE], options: [sub('sync', [{ name: 'dry_run', type: 5, value: true }])] }));
    expect(reply.content).toContain('doesn’t list you as an admin');
    expect(queue.items).toEqual([]);
  });
});
