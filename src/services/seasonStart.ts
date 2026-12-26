import type Database from 'better-sqlite3';
import {
  clearSeasonPreviews, getLeagueSeasonState, getSeasonPreview, hasRunningSeasonJob, hasSeasonJob,
  markLeagueSeasonActive, saveSeasonPreview, type LeagueSeasonState,
} from '../db/repositories/leagueSeasons.js';
import {
  auditLeagueRoster, LeagueMutationValidationError, SELF_DROP_LEAGUE_STATUS, type DiscordLeagueMember,
} from '../domain/leagueOperations.js';
import type { SeasonStartPlan } from '../domain/seasonPlans.js';
import { humanizeLeagueAuditIssues } from './leagueAuditPresentation.js';
import { acquireLeagueTransaction } from './leagueOperationCoordinator.js';
import { LeagueSheetInputError, type LoadedLeagueSnapshot } from './leagueSheets.js';

/** Only ever returns [A-Za-z0-9_-]: the ID is put into Google API URLs. */
export function parsePublicSheetLink(input: string): string | undefined {
  const text = input.trim().replace(/^<+/, '').split(/[\s>]/)[0]!;
  if (/^[A-Za-z0-9_-]{20,}$/.test(text)) return text;
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com' || url.port || url.username || url.password) return undefined;
  return /^(?:\/u\/\d+)?\/spreadsheets(?:\/u\/\d+)?\/d\/([A-Za-z0-9_-]{20,})/.exec(url.pathname)?.[1];
}

export type SeasonStartDeps = {
  db: Database.Database;
  operationScope: object;
  guildId: string;
  freeAgentRoleId: string;
  adminSpreadsheetId: string;
  sheetsFor(publicSpreadsheetId: string): { load(members: DiscordLeagueMember[], freeAgentRoleId: string): Promise<LoadedLeagueSnapshot> };
  workbookTitle(spreadsheetId: string): Promise<string>;
  members: { getMembers(): Promise<DiscordLeagueMember[]> };
  serviceAccountEmail?: string;
  now?: () => Date;
};

type SeasonStartInput = { actorUserId: string; seasonNumber: number; publicSpreadsheetId: string };

const refuse = (reason: string) => new LeagueMutationValidationError(`${reason} Nothing was changed.`);

/** Database-only checks; cheap enough to repeat right before the write. */
function assertCanStart(deps: SeasonStartDeps, input: SeasonStartInput): LeagueSeasonState {
  const { db, guildId } = deps;
  const { seasonNumber, publicSpreadsheetId } = input;
  const state = getLeagueSeasonState(db, guildId);
  if (state?.phase !== 'off-season') throw refuse('The league is not in the off-season, so there is no season to start.');
  if (hasRunningSeasonJob(db, guildId)) throw refuse('Season changes are still being made. Wait until they finish.');
  if (publicSpreadsheetId === deps.adminSpreadsheetId) throw refuse('That link is the Admin sheet. Use the public roster sheet link.');
  if (seasonNumber < state.seasonNumber) throw refuse(`Season ${state.seasonNumber} has already closed. Use a season number that is not lower.`);
  if (seasonNumber > state.seasonNumber) {
    if (publicSpreadsheetId === state.publicSpreadsheetId)
      throw refuse(`That is the Season ${state.seasonNumber} public sheet. A new season needs its own public sheet.`);
  } else {
    // Any earlier attempt counts: a later stopped one does not prove the rosters are intact.
    if (hasSeasonJob(db, guildId, 'clear-rosters', seasonNumber, ['COMPLETED', 'FAILED', 'RECONCILIATION_REQUIRED']))
      throw refuse(`Season ${seasonNumber} rosters may already be cleared, so it cannot be reopened. Start the next season number.`);
  }
  return state;
}

function sheetProblem(error: unknown, serviceAccountEmail?: string): unknown {
  const failure = error as { status?: unknown; response?: { status?: unknown }; message?: string };
  const status = failure?.status ?? failure?.response?.status;
  if (status === 403 || status === 404) {
    const account = serviceAccountEmail ? ` (${serviceAccountEmail})` : '';
    return refuse(`Rat could not open the sheet. Check the link, and share the sheet with the bot's Google account${account} as Editor.`);
  }
  if (status === 400) return refuse('A needed tab is missing or cannot be read. Check the tab names in the public roster sheet and the Admin sheet.');
  if (error instanceof LeagueSheetInputError) return refuse(`${error.operationalSummary} ${error.operationalNext}`);
  // Row problems in the hand-filled Admin tabs are plain errors that already name the row.
  if (error instanceof Error && /^(League Teams|Current Rosters|Player Name History) row \d+/.test(error.message))
    return refuse(error.message);
  return error;
}

async function inspect(deps: SeasonStartDeps, input: SeasonStartInput): Promise<SeasonStartPlan> {
  assertCanStart(deps, input);
  const explain = (error: unknown): never => { throw sheetProblem(error, deps.serviceAccountEmail); };
  const publicTitle = await deps.workbookTitle(input.publicSpreadsheetId).catch(explain);
  const members = await deps.members.getMembers();
  const { snapshot } = await deps.sheetsFor(input.publicSpreadsheetId).load(members, deps.freeAgentRoleId).catch(explain);
  const rostered = new Map(snapshot.rosters.map((row) => [row.discordId, row.player]));
  if (!rostered.size) throw refuse('No players are on Current Rosters in the Admin sheet. Fill in the rosters first.');
  const suspended = snapshot.names.filter((row) => row.leagueStatus === SELF_DROP_LEAGUE_STATUS && rostered.has(row.discordId));
  return {
    seasonNumber: input.seasonNumber,
    publicSpreadsheetId: input.publicSpreadsheetId,
    publicTitle,
    rosteredPlayers: rostered.size,
    freeAgents: new Set(snapshot.names
      .filter((row) => row.nameStatus === 'Current Discord Name' && row.leagueStatus === 'Free Agent')
      .map((row) => row.discordId)).size,
    problems: [...new Set(humanizeLeagueAuditIssues(snapshot, auditLeagueRoster(snapshot)))],
    suspendedOnRoster: [...new Set(suspended.map((row) => rostered.get(row.discordId)!))],
  };
}

function save(deps: SeasonStartDeps, actorUserId: string, plan: SeasonStartPlan): string {
  return saveSeasonPreview(deps.db, { guildId: deps.guildId, actorUserId, kind: 'start', plan, now: deps.now?.() ?? new Date() });
}

export async function previewSeasonStart(deps: SeasonStartDeps, input: SeasonStartInput): Promise<{ approvalReference: string; plan: SeasonStartPlan }> {
  const plan = await inspect(deps, input);
  return { approvalReference: save(deps, input.actorUserId, plan), plan };
}

const reviewed = (plan: SeasonStartPlan) => JSON.stringify([
  plan.publicTitle, plan.rosteredPlayers, [...plan.problems].sort(), [...plan.suspendedOnRoster].sort(),
]);

export async function confirmSeasonStart(
  deps: SeasonStartDeps,
  input: SeasonStartInput & { authorizeBeforeWrite(): Promise<void>; activate?: () => void },
): Promise<{ started: true; plan: SeasonStartPlan } | { started: false; reason: 'no-preview' | 'changed'; plan?: SeasonStartPlan }> {
  const release = await acquireLeagueTransaction(deps.operationScope, deps.guildId);
  try {
    const saved = getSeasonPreview(deps.db, deps.guildId, input.actorUserId, 'start')?.plan;
    if (!saved || saved.seasonNumber !== input.seasonNumber || saved.publicSpreadsheetId !== input.publicSpreadsheetId)
      return { started: false, reason: 'no-preview' };
    const plan = await inspect(deps, input);
    if (reviewed(plan) !== reviewed(saved)) {
      save(deps, input.actorUserId, plan);
      return { started: false, reason: 'changed', plan };
    }
    await input.authorizeBeforeWrite();
    deps.db.transaction(() => {
      const before = assertCanStart(deps, input);
      input.activate?.();
      markLeagueSeasonActive(deps.db, {
        guildId: deps.guildId, seasonNumber: input.seasonNumber, publicSpreadsheetId: input.publicSpreadsheetId,
        actorUserId: input.actorUserId, now: deps.now?.() ?? new Date(),
      });
      // Reopening an accidentally closed season keeps its original start date.
      if (before.seasonNumber === input.seasonNumber)
        deps.db.prepare('UPDATE league_season_state SET started_at=? WHERE guild_id=?').run(before.startedAt, deps.guildId);
      clearSeasonPreviews(deps.db, deps.guildId);
    })();
    return { started: true, plan };
  } finally {
    release();
  }
}
