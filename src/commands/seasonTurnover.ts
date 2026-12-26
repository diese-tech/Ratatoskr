import { MessageFlags, type ChatInputCommandInteraction, type Guild } from 'discord.js';
import type Database from 'better-sqlite3';
import { loadLeagueOperationsConfig } from '../config/league-operations.js';
import { getLeagueJobByDedupe, type LeagueJob } from '../db/repositories/leagueJobs.js';
import {
  connectedSheetsConfig, getLeagueSeasonState, getSeasonPreview, hasRunningSeasonJob, hasSeasonJob, latestSeasonJob, saveSeasonPreview,
} from '../db/repositories/leagueSeasons.js';
import { archiveSeason, getActiveSeason, getSeasonByNumber, setActiveSeason } from '../db/repositories/seasons.js';
import { LeagueMutationValidationError } from '../domain/leagueOperations.js';
import type { SeasonJobPayload, SeasonResetPlan, SeasonRolePlan, SeasonStartPlan } from '../domain/seasonPlans.js';
import { hasAccess } from '../services/authorization.js';
import { DiscordLeagueGateway } from '../services/leagueDiscord.js';
import { leagueJobWorkerFor, type LeagueJobWorker } from '../services/leagueJobWorker.js';
import { memberReadDeferralMessage } from '../services/leagueMemberReadMessages.js';
import { leagueStatusLabel } from '../services/leaguePresentation.js';
import {
  createGoogleLeagueSheetsGateway, LeagueSheetDriftError, LeagueSheetInputError, LeagueSheetsService,
  type LeagueSheetsConfig, type LeagueSheetsGateway,
} from '../services/leagueSheets.js';
import { closeLeagueForSeason } from '../services/seasonPhase.js';
import { buildSeasonRolePlan } from '../services/seasonRoles.js';
import { SeasonSheetsService } from '../services/seasonSheets.js';
import { confirmSeasonStart, parsePublicSheetLink, previewSeasonStart, type SeasonStartDeps } from '../services/seasonStart.js';

type Connection = {
  gateway: LeagueSheetsGateway; config: LeagueSheetsConfig; serviceAccountEmail?: string;
  discord: Pick<DiscordLeagueGateway, 'getMembers' | 'assertSeasonRoleOwnership'>;
  freeAgentRoleId: string; worker: Pick<LeagueJobWorker, 'enqueue'>;
};
export type SeasonTurnoverDeps = { db: Database.Database; operationScope: object; connect?: (guild: Guild) => Connection; now?: () => Date };

/** A role or roster review older than this must be read again before it can be approved. */
const REVIEW_LIFETIME_MS = 30 * 60_000;

function connectLeague(guild: Guild, operationScope: object): Connection {
  const environment = loadLeagueOperationsConfig();
  const { gateway, config } = createGoogleLeagueSheetsGateway();
  const account = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON!) as { client_email?: string };
  return { gateway, config, ...(account.client_email ? { serviceAccountEmail: account.client_email } : {}),
    discord: new DiscordLeagueGateway(guild, environment.transactionsChannelId),
    freeAgentRoleId: environment.freeAgentRoleId, worker: leagueJobWorkerFor(operationScope, guild.id) };
}

function list(items: string[], limit: number): string[] {
  return [...items.slice(0, limit).map((item) => `- ${item}`), ...(items.length > limit ? [`- and ${items.length - limit} more`] : [])];
}
const jobText = (job: LeagueJob | undefined) => job ? leagueStatusLabel(job.status) : 'Not started';

export function seasonTurnoverStatus(db: Database.Database, guildId: string): string[] {
  const state = getLeagueSeasonState(db, guildId);
  if (!state) return [];
  if (state.phase === 'active') return ['', `**Rosters:** connected for season ${state.seasonNumber}.`];
  const steps = (['clear-rosters', 'remove-roles'] as const).map((kind) => {
    const job = latestSeasonJob(db, guildId, kind, state.seasonNumber);
    const failed = (job?.result as { failed?: Array<{ displayName: string }> } | null)?.failed ?? [];
    return [`- ${kind === 'clear-rosters' ? 'Clear rosters' : 'Remove roles'}: ${jobText(job)}`,
      ...(job?.lastError && job.status !== 'COMPLETED' && ['BLOCKED_REVIEW', 'RECONCILIATION_REQUIRED'].includes(job.status) ? [`  ${job.lastError}`] : []),
      ...(failed.length ? [`  Check these members by hand: ${failed.slice(0, 10).map((member) => member.displayName).join(', ')}${failed.length > 10 ? ' and others' : ''}`] : [])].join('\n');
  });
  return ['', `**Off-season:** season ${state.seasonNumber} is closed. Roster checks and player changes are paused.`, ...steps,
    'When the new sheets are ready, run `/season start`.'].join('\n').slice(0, 1200).split('\n');
}

export async function handleSeasonTurnover(interaction: ChatInputCommandInteraction, deps: SeasonTurnoverDeps): Promise<void> {
  const guild = interaction.guild!;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const reply = (lines: string[]) => interaction.editReply({ content: lines.join('\n').slice(0, 1950), allowedMentions: { parse: [] } });
  const authorize = async () => {
    const member = await guild.members.fetch({ user: interaction.user.id, force: true });
    if (!hasAccess(member, 'ADMIN')) throw new LeagueMutationValidationError('You no longer have permission to do this. No changes were made.');
  };
  try {
    const connection = (deps.connect ?? ((target: Guild) => connectLeague(target, deps.operationScope)))(guild);
    const context = { interaction, deps, guildId: guild.id, actor: interaction.user.id, now: deps.now?.() ?? new Date(),
      confirm: interaction.options.getBoolean('confirm') === true, connection, reply, authorize };
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'close') await close(context);
    else if (subcommand === 'start') await start(context);
    else await step(context, subcommand as SeasonJobPayload['kind']);
  } catch (error) {
    const waiting = memberReadDeferralMessage(error, { unchanged: 'No changes were made.', retry: 'Try this command again' });
    if (waiting) { await reply([waiting]); return; }
    if (error instanceof LeagueMutationValidationError || error instanceof LeagueSheetInputError || error instanceof LeagueSheetDriftError) {
      await reply([error.message, ...(/no (?:changes|roles) were|nothing was/i.test(error.message) ? [] : ['No changes were made.'])]);
      return;
    }
    throw error;
  }
}

type Context = {
  interaction: ChatInputCommandInteraction; deps: SeasonTurnoverDeps; guildId: string; actor: string; now: Date; confirm: boolean;
  connection: Connection; reply: (lines: string[]) => Promise<unknown>; authorize: () => Promise<void>;
};

async function close({ interaction, deps: { db, operationScope }, guildId, actor, now, confirm, connection, reply, authorize }: Context) {
  const number = interaction.options.getInteger('number');
  const active = getActiveSeason(db, guildId);
  const state = getLeagueSeasonState(db, guildId);
  if (state?.phase === 'off-season') {
    await reply([`Season ${state.seasonNumber} is already closed. No changes were made.`, ...seasonTurnoverStatus(db, guildId)]);
    return;
  }
  const seasonNumber = state?.seasonNumber ?? active?.seasonNumber ?? number;
  if (!seasonNumber) {
    await reply(['Rat has no active season on record. Run `/season close` again with the number of the season that is ending. No changes were made.']);
    return;
  }
  if (number !== null && number !== seasonNumber) {
    await reply([`Season ${number} is not the active season, so it was not closed. The active season is ${seasonNumber}. No changes were made.`]);
    return;
  }
  if (!confirm || number === null) {
    await reply([`**Close season ${seasonNumber}?**`,
      'Rat will stop checking rosters, clear this season’s roster problems from League Status, and pause player changes until the next season starts.',
      'No roles, sheets or channels are changed by this step.',
      `To continue, run \`/season close number:${seasonNumber} confirm:true\`.`]);
    return;
  }
  await authorize();
  const result = await closeLeagueForSeason({ db, operationScope, guildId, seasonNumber, actorUserId: actor, now,
    checkedByHand: interaction.options.getBoolean('checked') === true,
    publicSpreadsheetId: connectedSheetsConfig(db, guildId, connection.config).publicSpreadsheetId,
    // The league can already be on season 2 while its channels were never created, so a missing record is fine.
    archive: () => {
      const current = getActiveSeason(db, guildId);
      if (current?.id !== active?.id) return false;
      return !current || current.seasonNumber !== seasonNumber || Boolean(archiveSeason(db, guildId, current.id));
    } });
  if (!result.closed) {
    await reply([`**Season ${seasonNumber} was not closed.** No changes were made. Finish these first:`, ...list(result.blockers, 10),
      ...(result.canConfirmByHand ? [`These player changes were interrupted, and Rat cannot finish them. Check each player’s Discord roles and both sheets yourself. Then run \`/season close number:${seasonNumber} confirm:true checked:true\`.`] : [])]);
    return;
  }
  connection.worker.enqueue('panel', {}, 'panel');
  await reply([`**Season ${seasonNumber} is closed.** Roster checks and player changes are paused.`,
    'Next, in any order:',
    '- `/season clear-rosters` saves a copy of Current Rosters, tags its players with this season, then clears it.',
    '- `/season remove-roles` removes team and division roles. You can also remove them by hand.',
    'When the new season’s sheets are ready, run `/season start`.']);
}

async function step(context: Context, kind: SeasonJobPayload['kind']) {
  const { interaction, deps: { db }, guildId, actor, now, confirm, connection, reply, authorize } = context;
  const state = getLeagueSeasonState(db, guildId);
  if (state?.phase !== 'off-season') {
    await reply(['This only works in the off-season. Close the season first with `/season close`. No changes were made.']);
    return;
  }
  const { seasonNumber } = state;
  const freeAgents = kind === 'remove-roles' && interaction.options.getBoolean('free_agents', true);
  const command = kind === 'clear-rosters' ? '/season clear-rosters confirm:true' : `/season remove-roles free_agents:${freeAgents} confirm:true`;

  let notice: string[] = [];
  if (confirm) {
    const saved = getSeasonPreview(db, guildId, actor, kind);
    const accepted = saved && getLeagueJobByDedupe(db, guildId, `season:${saved.approvalReference}`);
    if (accepted) {
      await reply([`This was already approved. Status: ${jobText(accepted)}. Nothing new was started.`,
        ...(['BLOCKED_REVIEW', 'FAILED', 'RECONCILIATION_REQUIRED'].includes(accepted.status)
          ? [`To continue, run \`${command.replace(' confirm:true', '')}\` for a new preview.`] : []), ...seasonTurnoverStatus(db, guildId)]);
      return;
    }
    const usable = saved && now.getTime() - Date.parse(saved.createdAt) < REVIEW_LIFETIME_MS
      && (kind !== 'remove-roles' || (saved.plan as SeasonRolePlan).includesFreeAgents === freeAgents);
    if (usable && !hasRunningSeasonJob(db, guildId) && !clearedAlready(db, guildId, kind, seasonNumber)) {
      await authorize();
      // Re-read after waiting: the season may have changed while access was checked.
      const current = getLeagueSeasonState(db, guildId);
      if (getSeasonPreview(db, guildId, actor, kind)?.approvalReference === saved.approvalReference
        && current?.phase === 'off-season' && current.seasonNumber === seasonNumber && !hasRunningSeasonJob(db, guildId)) {
        connection.worker.enqueue('season', { kind, plan: saved.plan, actorUserId: actor, approvalReference: saved.approvalReference, seasonNumber },
          `season:${saved.approvalReference}`);
        await reply([kind === 'clear-rosters' ? '**Approved.** Rat is saving the copy, then clearing the rosters.'
          : `**Approved.** Rat is removing roles from ${(saved.plan as SeasonRolePlan).members.length} members. This can take several minutes.`,
          'Rat will post in the staff channel when it is done. Check progress with `/season status`; do not send this command again.']);
        return;
      }
    }
    notice = ['Nothing was approved yet. Please read this up-to-date preview first.', ''];
  }
  if (hasRunningSeasonJob(db, guildId)) {
    await reply(['Another season step is still running. Wait for it to finish, then run this command again. Nothing new was started.', ...seasonTurnoverStatus(db, guildId)]);
    return;
  }
  if (clearedAlready(db, guildId, kind, seasonNumber)) {
    await reply([`Season ${seasonNumber}’s rosters were already cleared. Rat will not clear them twice, so new names are safe. No changes were made.`]);
    return;
  }

  let plan: SeasonResetPlan | SeasonRolePlan;
  let lines: string[];
  if (kind === 'clear-rosters') {
    const reset = await new SeasonSheetsService(connection.gateway, connection.config.adminSpreadsheetId)
      .previewReset({ seasonNumber, startedAt: state.startedAt });
    if (!reset.rosterRows.length && !reset.nameRows.length) {
      await reply(['Current Rosters is already empty and every player is already tagged. There is nothing to clear. No changes were made.']);
      return;
    }
    const inactive = reset.nameRows.filter((row) => row.statusBefore.join('|') !== row.statusAfter.join('|')).length;
    plan = reset;
    const names = reset.rosterRows.map((row) => String(row.before[5] ?? '')).filter(Boolean);
    const next = getActiveSeason(db, guildId);
    lines = [`**Clear season ${seasonNumber} rosters?** Only the Admin sheet changes.`,
      ...(names.length ? [`Current Rosters now lists: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`] : []),
      ...(next ? [`**Season ${next.seasonNumber} was already created.** If Current Rosters holds its new players, do not continue.`] : []),
      `- Copy ${reset.rosterRows.length} Current Rosters rows to a tab named "${reset.archiveTab}", then clear them`,
      `- Add this season to ${reset.stampedPlayers} players in the "Seasons" column of Player Name History`,
      `- Set ${inactive} players to Inactive`,
      'Name history, transaction history and self-drop suspensions stay. The public roster sheet is not changed.'];
  } else {
    const sheets = new LeagueSheetsService(connection.gateway, connection.config);
    const members = await connection.discord.getMembers();
    const roles = buildSeasonRolePlan({ teams: await sheets.listTeams(), members, freeAgentRoleId: connection.freeAgentRoleId, includeFreeAgents: freeAgents });
    if (!roles.members.length) {
      await reply(['No member has a team or division role to remove. No changes were made.']);
      return;
    }
    await connection.discord.assertSeasonRoleOwnership(roles.roleIds);
    plan = roles;
    lines = [`**Remove season ${seasonNumber} roles from ${roles.members.length} members?**`,
      `- Roles removed: ${roles.roleIds.map((id) => `<@&${id}>`).join(' ')}`.slice(0, 1000),
      `- Free Agent role: ${freeAgents ? 'also removed' : 'kept'}`,
      'No other role is removed by this step, and no sheet is changed.',
      ...(latestSeasonJob(db, guildId, kind, seasonNumber)?.status === 'COMPLETED'
        ? ['**These roles were already removed once this off-season.** Continuing also removes any new season roles staff have given out since.'] : [])];
  }
  await reply([...notice, ...lines, `To continue, run \`${command}\` within 30 minutes.`]);
  // Saved only after staff could read it.
  saveSeasonPreview(db, kind === 'clear-rosters'
    ? { guildId, actorUserId: actor, kind, plan: plan as SeasonResetPlan, now }
    : { guildId, actorUserId: actor, kind, plan: plan as SeasonRolePlan, now } as never);
}

function clearedAlready(db: Database.Database, guildId: string, kind: SeasonJobPayload['kind'], seasonNumber: number): boolean {
  return kind === 'clear-rosters' && hasSeasonJob(db, guildId, kind, seasonNumber, ['COMPLETED']);
}

async function start({ interaction, deps: { db, operationScope, now: clock }, guildId, actor, confirm, connection, reply, authorize }: Context) {
  const seasonNumber = interaction.options.getInteger('number', true);
  const publicSpreadsheetId = parsePublicSheetLink(interaction.options.getString('public_sheet', true));
  if (!publicSpreadsheetId) {
    await reply(['That is not a Google Sheets link. Copy the link from the new public roster sheet and try again. No changes were made.']);
    return;
  }
  const checkRecord = () => {
    const active = getActiveSeason(db, guildId);
    // Reopening the season just closed is an undo, so a newer season that was only created must not block it.
    if (active && active.seasonNumber !== seasonNumber && getLeagueSeasonState(db, guildId)?.seasonNumber !== seasonNumber)
      throw new LeagueMutationValidationError(`Season ${active.seasonNumber} is the active season in Rat, so season ${seasonNumber} cannot start. No changes were made.`);
    return active && active.seasonNumber !== seasonNumber ? active : undefined;
  };
  const setAside = checkRecord();
  const startDeps: SeasonStartDeps = { db, operationScope, guildId, freeAgentRoleId: connection.freeAgentRoleId,
    adminSpreadsheetId: connection.config.adminSpreadsheetId, members: connection.discord,
    sheetsFor: (id) => new LeagueSheetsService(connection.gateway, { ...connection.config, publicSpreadsheetId: id }),
    workbookTitle: async (id) => (await connection.gateway.getWorkbookProperties!(id)).title,
    ...(connection.serviceAccountEmail ? { serviceAccountEmail: connection.serviceAccountEmail } : {}), ...(clock ? { now: clock } : {}) };
  const request = { actorUserId: actor, seasonNumber, publicSpreadsheetId };
  let plan: SeasonStartPlan | undefined;
  let notice: string[] = [];
  if (confirm) {
    const result = await confirmSeasonStart(startDeps, { ...request, authorizeBeforeWrite: authorize, activate: () => {
      // Undoing an accidental close reopens the archived season record too.
      checkRecord();
      const record = getSeasonByNumber(db, guildId, seasonNumber);
      if (record?.status !== 'archived') return;
      setActiveSeason(db, guildId, record.id);
      db.prepare('UPDATE seasons SET archived_at=NULL WHERE id=?').run(record.id);
    } });
    if (result.started) {
      connection.worker.enqueue('audit', { trigger: 'startup' }, 'audit:startup');
      connection.worker.enqueue('panel', {}, 'panel');
      await reply([`**Season ${seasonNumber} has started.** Rat is connected to "${result.plan.publicTitle}". Roster checks and player changes are back on.`,
        ...(result.plan.problems.length ? [`${result.plan.problems.length} roster problems still need fixing. They will show on League Status after the check that is running now.`] : [])]);
      return;
    }
    plan = result.plan;
    notice = [plan ? 'The records changed since your last preview, so the season was not started. Please read this new preview.'
      : 'Nothing was approved yet. Please read this preview first.', ''];
  }
  plan ??= (await previewSeasonStart(startDeps, request)).plan;
  await reply([...notice, `**Start season ${seasonNumber}?** Rat will connect to "${plan.publicTitle}".`,
    'No changes were made yet. To start, run the same command again with `confirm:true`.',
    ...(setAside ? [`Season ${setAside.seasonNumber} was already created. Its channels stay, and you can run \`/season create number:${setAside.seasonNumber}\` again after this season ends.`] : []),
    `- ${plan.rosteredPlayers} players on teams, ${plan.freeAgents} free agents`,
    ...(plan.suspendedOnRoster.length ? ['**On a team but still marked as self-drop suspended:**', ...list(plan.suspendedOnRoster, 10)] : []),
    ...(plan.problems.length ? [`**${plan.problems.length} things do not match yet:**`, ...list(plan.problems.map((text) => text.slice(0, 160)), 7),
      'You can fix these first and run the preview again, or start now and fix them from League Status.'] : ['Everything matches.'])]);
}
