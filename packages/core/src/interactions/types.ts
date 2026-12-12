import type {
  APIChatInputApplicationCommandInteraction,
  APIInteraction,
  APIMessageComponentInteraction,
  APIModalInteractionResponseCallbackData,
  APIModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import type { PlasmaTrackApi } from '../api/client.ts';
import type { OutgoingFile, OutgoingMessage } from '../discord/rest.ts';
import type { Logger } from '../log.ts';
import type { MediaFetcher } from '../media.ts';
import type { ImageCompressor, ImageRenderer } from '../render/client.ts';
import type { Clock, DedupeStore, ManualDraftStore, NoticeKind, NoticeStore, TokenGrantStore, WorkQueue } from '../ports.ts';
import type { RankBackfillRun, RankGuild } from '../ranks/process.ts';
import type { TruckersMpLookup } from '../truckersmp/client.ts';
import type { WebhookEnvelope } from '../webhooks/events.ts';

/**
 * Who may use a handler (owner's decision, 2026-10-14: every PlasmaTrack
 * command needs a role):
 * - public: anyone, anywhere (only /about);
 * - member: in a configured server, with one of its member or moderator roles;
 * - moderator: in a configured server, with one of its moderator roles.
 */
export type Access = 'public' | 'member' | 'moderator';

/**
 * What a handler may answer with. Handlers are synchronous and get no I/O
 * dependencies, so the first response always fits Discord's 3-second window.
 * Anything that needs I/O returns `defer` with a task that runs from the queue.
 */
export type HandlerResult =
  | { kind: 'reply'; message: OutgoingMessage; ephemeral: boolean }
  /** A modal must be the first response; it cannot follow a deferral. */
  | { kind: 'modal'; modal: APIModalInteractionResponseCallbackData }
  | { kind: 'defer'; ephemeral: boolean; task: TaskRequest }
  /** For buttons: acknowledge without a new message, then edit the message from the task. */
  | { kind: 'defer-update'; task: TaskRequest }
  /** For buttons: replace the message the button is on, immediately (no I/O). */
  | { kind: 'update'; message: OutgoingMessage };

/** Must survive a JSON round trip (it travels through the queue). Never put player tokens here. */
export interface TaskRequest {
  name: string;
  input: unknown;
}

export interface HandlerContext<I extends APIInteraction> {
  interaction: I;
  userId: string;
}

export interface CommandDefinition {
  access: Access;
  /** Registration payload; `contexts`, `integration_types` and permissions are derived from `access`. */
  json: Omit<
    RESTPostAPIChatInputApplicationCommandsJSONBody,
    'contexts' | 'integration_types' | 'dm_permission' | 'default_member_permissions'
  >;
  handle(ctx: HandlerContext<APIChatInputApplicationCommandInteraction>): HandlerResult;
}

/** Buttons and selects; matched on the part of `custom_id` before the first `:`. */
export interface ComponentDefinition {
  prefix: string;
  access: Access;
  handle(ctx: HandlerContext<APIMessageComponentInteraction>, arg: string): HandlerResult;
}

/** Modal submissions; matched like components. */
export interface ModalDefinition {
  prefix: string;
  access: Access;
  handle(ctx: HandlerContext<APIModalSubmitInteraction>, arg: string): HandlerResult;
}

export interface InteractionHandlers {
  commands: CommandDefinition[];
  components: ComponentDefinition[];
  modals: ModalDefinition[];
}

/** The interaction fields a queued task needs to answer. The token is valid for 15 minutes. */
export interface InteractionRef {
  id: string;
  applicationId: string;
  token: string;
  userId: string;
  guildId?: string;
  receivedAt: number;
}

export type QueueMessage =
  | { type: 'interaction-task'; task: TaskRequest; interaction: InteractionRef; noticeHint: boolean }
  | { type: 'notice-hint'; interaction: InteractionRef }
  /** A verified server webhook; `chunk` numbers the parts of a split recipient list. */
  | { type: 'webhook'; backend: string; event: WebhookEnvelope; chunk: number }
  /** One DM to one player (fan-out of a webhook). `key` deduplicates it. */
  | {
      type: 'player-dm';
      backend: string;
      key: string;
      userId: string;
      message: OutgoingMessage;
      notice: { kind: NoticeKind; text: string };
    }
  /** Bring one player's driver rank role up to date (after a job.scored webhook). */
  | { type: 'rank-sync'; backend: string; userId: string; source: string }
  /** One page of a moderator's rank backfill; sends the next page itself. */
  | { type: 'rank-backfill'; run: RankBackfillRun };

export type ProcessResult =
  | { status: 'done' }
  | { status: 'retry'; delaySeconds: number }
  | { status: 'dropped'; reason: string };

/** What tasks can talk to. Implemented by `DiscordRest`; faked in tests. */
export interface DiscordSender {
  editOriginal(interactionToken: string, message: OutgoingMessage, files?: OutgoingFile[]): Promise<unknown>;
  followup(interactionToken: string, message: OutgoingMessage, files?: OutgoingFile[]): Promise<unknown>;
  sendDirectMessage(userId: string, message: OutgoingMessage): Promise<void>;
  postChannelMessage(channelId: string, message: OutgoingMessage): Promise<string>;
  editChannelMessage(channelId: string, messageId: string, message: OutgoingMessage): Promise<void>;
}

export interface TaskDeps {
  discord: DiscordSender;
  notices: NoticeStore;
  clock: Clock;
  logger: Logger;
  renderer: ImageRenderer;
  /** Shrinks evidence images before upload (the renderer). */
  images: ImageCompressor;
  /** Downloads Discord attachments and the server's signed image links. */
  media: MediaFetcher;
  /** Manual submissions being prepared. */
  drafts: ManualDraftStore;
  /**
   * The PlasmaTrack backend of the server the interaction came from, or null
   * when that backend isn't connected yet. Resolved per interaction.
   */
  api: PlasmaTrackApi | null;
  /** That backend's name (scopes notices); null outside a configured server. */
  backend: string | null;
  /** Confirms reported TruckersMP accounts against TruckersMP's public API. */
  truckersmp: TruckersMpLookup;
  /** Moderator-issued tokens waiting for their player. */
  grants: TokenGrantStore;
  /** A backend's API by name (a token grant remembers its backend), or null if not connected. */
  apiByName(name: string): PlasmaTrackApi | null;
  noticeTtlDays: number;
  /** Background work (e.g. a rank backfill's pages). */
  queue: WorkQueue<QueueMessage>;
  dedupe: DedupeStore;
  /** Discord servers using this backend that keep driver rank roles. */
  rankGuilds(backend: string): RankGuild[];
}

export interface TaskOutput {
  message: OutgoingMessage;
  files?: OutgoingFile[];
  /** Runs only after Discord accepted the message (e.g. mark notices read). */
  afterDelivered?: () => Promise<void>;
}

export interface TaskDefinition {
  name: string;
  run(input: unknown, ctx: { interaction: InteractionRef; deps: TaskDeps }): Promise<TaskOutput>;
}

/** Thrown by a task for a failure worth retrying from the queue. */
export class RetryableError extends Error {
  override name = 'RetryableError';
  readonly delaySeconds: number;

  constructor(message: string, delaySeconds = 5) {
    super(message);
    this.delaySeconds = delaySeconds;
  }
}

/** Thrown by a task for a failure the user should see as-is (no retry). */
export class UserFacingError extends Error {
  override name = 'UserFacingError';
}
