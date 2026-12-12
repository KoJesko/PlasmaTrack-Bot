import type { APIEmbed } from 'discord-api-types/v10';
import { apiFailure, requireApi } from '../api/errors.ts';
import { ApplicationCommandOptionType, MessageFlags } from '../discord/constants.ts';
import type { CommandDefinition, TaskDefinition } from '../interactions/types.ts';
import { DRIVER_RANKS } from '../ranks/driver-ranks.ts';
import { rankFor, totalPoints } from '../ranks/rank.ts';
import { booleanOption, PRIVATE_OPTION, userOption } from './options.ts';

// /rank: a driver's rank from their points (ETS2 + ATS). Read-only: roles are
// kept up to date by the job.scored webhook and /ranks sync.

export const RANK_TASK = 'player.rank';

interface RankInput {
  target: string;
  private: boolean;
}

export const rankCommand: CommandDefinition = {
  access: 'member',
  json: {
    name: 'rank',
    description: 'A driver’s rank, points, and how far it is to the next rank',
    options: [
      { type: ApplicationCommandOptionType.User, name: 'user', description: 'Whose rank (default: yours)', required: false },
      PRIVATE_OPTION,
    ],
  },
  handle: ({ interaction, userId }) => {
    const priv = booleanOption(interaction, 'private') ?? false;
    const input: RankInput = { target: userOption(interaction, 'user') ?? userId, private: priv };
    return { kind: 'defer', ephemeral: priv, task: { name: RANK_TASK, input } };
  },
};

export const rankTask: TaskDefinition = {
  name: RANK_TASK,
  async run(input, { interaction, deps }) {
    const { target, private: priv } = input as RankInput;
    const profile = await requireApi(deps)
      .getPlayer(target)
      .catch((err: unknown) => {
        throw apiFailure(err);
      });
    const flags = priv ? MessageFlags.Ephemeral : 0;
    if (!profile.linked) {
      const content =
        target === interaction.userId ? 'You haven’t linked PlasmaTrack yet. Use `/token new` to start.' : `<@${target}> hasn’t linked PlasmaTrack.`;
      return { message: { content, flags } };
    }

    const points = totalPoints(profile);
    const standing = rankFor(points);
    const embed: APIEmbed = {
      title: standing.rank.name,
      description: `<@${target}> · rank ${standing.index + 1} of ${DRIVER_RANKS.length}`,
      fields: [
        {
          name: 'Points',
          value: `**${points}** (ETS2 ${profile.stats.ets2.points} · ATS ${profile.stats.ats.points})`,
        },
        standing.next
          ? { name: 'Next rank', value: `**${standing.next.name}** at ${standing.next.points} points: **${standing.remaining}** to go` }
          : { name: 'Next rank', value: 'None: this is the top rank.' },
      ],
      footer: { text: 'Valid and approved jobs in both games. Points held for review count once approved.' },
    };
    return { message: { embeds: [embed], flags } };
  },
};
