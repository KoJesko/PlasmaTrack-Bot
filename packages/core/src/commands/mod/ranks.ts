import { ApplicationCommandOptionType } from '../../discord/constants.ts';
import { UserFacingError, type CommandDefinition, type TaskDefinition } from '../../interactions/types.ts';
import { BACKFILL_LOCK_TTL_S, backfillLockKey, emptyTally, type RankBackfillRun } from '../../ranks/process.ts';
import { booleanOption } from '../options.ts';
import { adminFor, modFailure, privateMessage } from './common.ts';

// /ranks sync: give every driver on this server's backend the rank role their
// points earn (a backfill, e.g. right after turning driver ranks on). It runs
// from the queue a leaderboard page at a time, paced for Discord's limits, and
// posts a summary to the review channel.

export const RANKS_SYNC_TASK = 'mod.ranks.sync';

export const ranksCommand: CommandDefinition = {
  access: 'moderator',
  json: {
    name: 'ranks',
    description: 'Driver rank roles (moderators)',
    options: [
      {
        type: ApplicationCommandOptionType.Subcommand,
        name: 'sync',
        description: 'Set every driver’s rank role from their points',
        options: [
          {
            type: ApplicationCommandOptionType.Boolean,
            name: 'dry_run',
            description: 'True: only report what would change. False: change roles.',
            required: true,
          },
        ],
      },
    ],
  },
  handle: ({ interaction }) => ({
    kind: 'defer',
    ephemeral: true,
    task: { name: RANKS_SYNC_TASK, input: { dryRun: booleanOption(interaction, 'dry_run') ?? true } },
  }),
};

export const ranksSyncTask: TaskDefinition = {
  name: RANKS_SYNC_TASK,
  async run(input, { interaction, deps }) {
    const { dryRun } = input as { dryRun: boolean };
    const guildId = interaction.guildId;
    const guild = deps.backend && guildId ? deps.rankGuilds(deps.backend).find((g) => g.guildId === guildId) : undefined;
    if (!deps.backend || !guildId || !guild) {
      throw new UserFacingError('Driver ranks aren’t turned on in this server (`driver_ranks` in the bot’s GUILDS config).');
    }
    // Only PlasmaTrack admins: the server checks the actor on every admin call.
    await adminFor(deps, interaction)
      .reviewQueueCount()
      .catch((err: unknown) => {
        throw modFailure(err);
      });

    if (!dryRun && !(await deps.dedupe.claim(backfillLockKey(guildId), BACKFILL_LOCK_TTL_S))) {
      throw new UserFacingError('A rank backfill is already running in this server. Its summary goes to the review channel when it finishes.');
    }
    const run: RankBackfillRun = {
      id: interaction.id,
      backend: deps.backend,
      guildId,
      dryRun,
      requestedBy: interaction.userId,
      game: 'ets2',
      cursor: null,
      tally: emptyTally(),
      samples: [],
    };
    try {
      await deps.queue.send({ type: 'rank-backfill', run });
    } catch (err) {
      if (!dryRun) await deps.dedupe.release(backfillLockKey(guildId));
      throw err;
    }
    deps.logger.info('driver rank backfill started', { runId: run.id, guildId, dryRun, requestedBy: run.requestedBy });

    const where = guild.reviewChannel ? `<#${guild.reviewChannel}>` : 'the bot’s logs (this server has no review channel)';
    return {
      message: privateMessage({
        content: dryRun
          ? `Started a dry run: nothing will change. It checks every driver on the leaderboards, and the report goes to ${where}.`
          : `Started: every driver on the leaderboards gets the rank role their points earn, about one role change a second. The summary goes to ${where}.`,
      }),
    };
  },
};
