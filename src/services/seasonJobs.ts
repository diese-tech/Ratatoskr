import type Database from 'better-sqlite3';
import { getLeagueSeasonState } from '../db/repositories/leagueSeasons.js';
import { LeagueMutationValidationError } from '../domain/leagueOperations.js';
import type { SeasonJobPayload } from '../domain/seasonPlans.js';
import { LeagueJobBlockedError } from './leagueJobWorker.js';
import { acquireLeagueTransaction } from './leagueOperationCoordinator.js';
import { LeagueSheetDriftError, LeagueSheetInputError } from './leagueSheets.js';
import { runSeasonRoleRemoval, type SeasonRolePort } from './seasonRoles.js';
import { SeasonPartlySavedError, type SeasonSheetsService } from './seasonSheets.js';

export type SeasonRoleResult = Awaited<ReturnType<typeof runSeasonRoleRemoval>>;

/** Runs one approved season step. Every step only does what is left, so the worker may retry or resume it. */
export async function runSeasonJob(input: {
  db: Database.Database; operationScope: object; guildId: string; payload: SeasonJobPayload;
  sheets?: Pick<SeasonSheetsService, 'applyReset'>;
  discord: SeasonRolePort & { notifyStaff(content: string): Promise<void> };
  authorize(): Promise<void>;
  lastAttempt?: boolean;
}): Promise<unknown> {
  const { payload, guildId } = input;
  // Holding the lock keeps /season start from reconnecting rosters while a step is running.
  const release = await acquireLeagueTransaction(input.operationScope, guildId);
  let result: SeasonRoleResult | undefined;
  let stopped: LeagueJobBlockedError | undefined;
  try {
    const state = getLeagueSeasonState(input.db, guildId);
    if (state?.phase !== 'off-season' || state.seasonNumber !== payload.seasonNumber)
      throw new LeagueJobBlockedError('BLOCKED_REVIEW', `Season ${payload.seasonNumber} is no longer the closed season. Rat stopped this step.`);
    if (payload.kind === 'clear-rosters') {
      if (!input.sheets) throw new Error('Season sheet access is unavailable.');
      await input.sheets.applyReset(payload.plan, input.authorize);
    } else {
      result = await runSeasonRoleRemoval({ plan: payload.plan, discord: input.discord, authorize: input.authorize,
        onProgress: (done, total) => console.log(`Season role removal: ${done}/${total} members checked.`) });
    }
  } catch (error) {
    if (error instanceof LeagueJobBlockedError) stopped = error;
    else if (error instanceof SeasonPartlySavedError) stopped = new LeagueJobBlockedError('RECONCILIATION_REQUIRED', error.message);
    else if (error instanceof LeagueSheetDriftError || error instanceof LeagueSheetInputError || error instanceof LeagueMutationValidationError)
      stopped = new LeagueJobBlockedError('BLOCKED_REVIEW', error.message);
    // Anything else (Google or Discord trouble, an unconfirmed write) is safe to try again: only what is left is done.
    else if (!input.lastAttempt) throw error;
    else {
      console.error('Season step gave up after its last attempt:', error);
      stopped = new LeagueJobBlockedError('RECONCILIATION_REQUIRED',
        'Google or Discord kept failing, so Rat could not finish. Some changes may already have been made.');
    }
  } finally { release(); }
  if (stopped) {
    try { await input.discord.notifyStaff(`**Rat stopped a season ${payload.seasonNumber} step (${seasonStepLabel(payload.kind)}).** ${stopped.message} Check \`/season status\` before doing anything else.`.slice(0, 1900)); }
    catch (error) { console.error('Season step stopped, but the staff message could not be sent:', error); }
    throw stopped;
  }
  try { await input.discord.notifyStaff(seasonStepFinishedText(payload, result)); }
  catch (error) { console.error('Season step finished, but the staff message could not be sent:', error); }
  return result ?? { cleared: payload.kind === 'clear-rosters' ? payload.plan.rosterRows.length : 0 };
}

export const seasonStepLabel = (kind: SeasonJobPayload['kind']): string =>
  kind === 'clear-rosters' ? 'clearing the rosters' : 'removing roles';

export function seasonStepFinishedText(payload: SeasonJobPayload, result?: SeasonRoleResult): string {
  if (payload.kind === 'clear-rosters')
    return `**Season ${payload.seasonNumber} rosters cleared.** ${payload.plan.rosterRows.length} roster rows were copied to the "${payload.plan.archiveTab}" tab and then cleared. Name and transaction history were kept.`;
  const failed = result?.failed ?? [];
  const names = failed.slice(0, 20).map((member) => member.displayName).join(', ');
  return [`**Season ${payload.seasonNumber} roles removed.** ${(result?.removed ?? 0) + (result?.alreadyClear ?? 0)} members no longer have the season's roles.`,
    ...(result?.leftServer ? [`${result.leftServer} had already left the server.`] : []),
    ...(failed.length ? [`Rat could not finish ${failed.length}: ${names}${failed.length > 20 ? ' and others' : ''}. Check their roles in Discord and remove any that are left by hand.`] : [])].join('\n').slice(0, 1900);
}
