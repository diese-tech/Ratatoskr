import { LeagueMutationValidationError } from '../domain/leagueOperations.js';
import { ACTIVE_STATUSES, buildSeasonResetPlan, CURRENT_NAME_STATUS } from '../domain/seasonReset.js';
import { SEASON_TAG_COLUMN, type SeasonCell, type SeasonResetPlan } from '../domain/seasonPlans.js';
import {
  LeagueSheetDriftError,
  LeagueSheetReconciliationRequiredError,
  type LeagueSheetsGateway,
  type SheetValueUpdate,
} from './leagueSheets.js';

const ROSTERS_TAB = 'Current Rosters';
const NAMES_TAB = 'Player Name History';
const range = (tab: string, cells: string) => `'${tab.replaceAll("'", "''")}'!${cells}`;
const text = (cell: SeasonCell | undefined): string => String(cell ?? '').trim();
const sameRow = (left: SeasonCell[], right: SeasonCell[]) =>
  Array.from({ length: 10 }, (_, column) => text(left[column]) === text(right[column])).every(Boolean);
const populated = (row: SeasonCell[]) => row.some((cell) => text(cell));

/** The sheets differ from the review and some of the approved changes are already in them. */
export class SeasonPartlySavedError extends LeagueSheetDriftError {}

function copyMatches(plan: SeasonResetPlan, copy: SeasonCell[][]): boolean {
  const planned = new Set(plan.rosterRows.map((row) => row.sheetRow));
  return plan.rosterRows.every((row) => sameRow(copy[row.sheetRow - 5] ?? [], row.before))
    && copy.every((row, index) => index === 0 || !populated(row) || planned.has(index + 5));
}

export class SeasonSheetsService {
  constructor(private readonly gateway: LeagueSheetsGateway, private readonly adminSpreadsheetId: string) {}

  private read(ranges: string[]): Promise<SeasonCell[][][]> {
    return this.gateway.getValuesBatch
      ? this.gateway.getValuesBatch(this.adminSpreadsheetId, ranges, { purpose: 'fresh' })
      : Promise.all(ranges.map((entry) => this.gateway.getValues(this.adminSpreadsheetId, entry, { purpose: 'fresh' })));
  }

  async previewReset(input: { seasonNumber: number; startedAt: string | null }): Promise<SeasonResetPlan> {
    const [rosters, names, history] = await this.read([
      range(ROSTERS_TAB, 'A5:J'), range(NAMES_TAB, 'A5:L'), range('Transaction History', 'A6:M'),
    ]);
    const plan = buildSeasonResetPlan({ ...input, rosters: rosters!, names: names!, history: history! });
    if (plan.rosterRows.length || plan.nameRows.length) await this.assertCopyUsable(plan);
    return plan;
  }

  /** An older copy that differs would make every approval fail, so staff must hear about it at the preview. */
  private async assertCopyUsable(plan: SeasonResetPlan): Promise<void> {
    const workbook = await this.gateway.getWorkbookProperties!(this.adminSpreadsheetId);
    if (!workbook.sheets.some((sheet) => sheet.title === plan.archiveTab)) return;
    const [copy] = await this.read([range(plan.archiveTab, 'A5:J')]);
    if (!copyMatches(plan, copy!))
      throw new LeagueMutationValidationError(`The Admin sheet already has a "${plan.archiveTab}" tab that differs from Current Rosters. Rename that tab to keep it, then run this again. No changes were made.`);
  }

  /**
   * Reads the sheets fresh, refuses anything that differs from the reviewed plan,
   * and returns only what is still left to do.
   */
  private async inspect(plan: SeasonResetPlan, wroteThisRun = false) {
    const workbook = await this.gateway.getWorkbookProperties!(this.adminSpreadsheetId);
    const archived = workbook.sheets.some((sheet) => sheet.title === plan.archiveTab);
    const [rosters, names, archive] = await this.read([
      range(ROSTERS_TAB, 'A5:J'), range(NAMES_TAB, 'A5:L'),
      ...(archived ? [range(plan.archiveTab, 'A5:J')] : []),
    ]) as [SeasonCell[][], SeasonCell[][], SeasonCell[][]?];

    const updates: SheetValueUpdate[] = [];
    const problems: string[] = [];
    let saved = wroteThisRun;
    let cleared = 0;

    const header = text(names[0]?.[11]);
    if (header === '') updates.push({ range: range(NAMES_TAB, 'L5'), values: [[SEASON_TAG_COLUMN]] });
    else if (header !== SEASON_TAG_COLUMN) problems.push('Cell L5 in Player Name History changed.');

    for (const { sheetRow, before } of plan.rosterRows) {
      const row = rosters[sheetRow - 5] ?? [];
      if (!populated(row)) { cleared += 1; saved = true; }
      else if (sameRow(row, before))
        updates.push({ range: range(ROSTERS_TAB, `A${sheetRow}:J${sheetRow}`), values: [Array<string>(10).fill('')] });
      else problems.push(`Current Rosters row ${sheetRow} changed.`);
    }
    const plannedRows = new Set(plan.rosterRows.map((row) => row.sheetRow));
    rosters.forEach((row, index) => {
      if (index > 0 && !plannedRows.has(index + 5) && populated(row))
        problems.push(`Current Rosters row ${index + 5} was added.`);
    });

    for (const planned of plan.nameRows) {
      const row = names[planned.sheetRow - 5] ?? [];
      const status = JSON.stringify([text(row[5]), text(row[6])]);
      const seasons = text(row[11]);
      const statusChanges = JSON.stringify(planned.statusBefore) !== JSON.stringify(planned.statusAfter);
      const seasonsChange = planned.seasonsBefore !== planned.seasonsAfter;
      const statusDone = status === JSON.stringify(planned.statusAfter);
      const seasonsDone = seasons === planned.seasonsAfter;
      if (text(row[0]) !== planned.discordId || text(row[3]) !== CURRENT_NAME_STATUS
        || (!statusDone && status !== JSON.stringify(planned.statusBefore))
        || (!seasonsDone && seasons !== planned.seasonsBefore)) {
        problems.push(`Player Name History row ${planned.sheetRow} changed.`);
      }
      if ((statusChanges && statusDone) || (seasonsChange && seasonsDone)) saved = true;
      if (!statusDone) updates.push({ range: range(NAMES_TAB, `F${planned.sheetRow}:G${planned.sheetRow}`), values: [planned.statusAfter] });
      if (!seasonsDone) updates.push({ range: range(NAMES_TAB, `L${planned.sheetRow}`), values: [[planned.seasonsAfter]] });
    }

    const reviewedRows = new Map([...plan.nameRows, ...plan.otherCurrentRows].map((row) => [row.sheetRow, row.discordId]));
    const changing = new Set(plan.nameRows.map((row) => row.sheetRow));
    names.forEach((row, index) => {
      const sheetRow = index + 5;
      if (index === 0 || text(row[3]) !== CURRENT_NAME_STATUS || changing.has(sheetRow)) return;
      if (reviewedRows.get(sheetRow) !== text(row[0]) || ACTIVE_STATUSES.has(text(row[6])))
        problems.push(`Player Name History row ${sheetRow} was added or changed.`);
    });

    if (archived) {
      if (!copyMatches(plan, archive ?? []))
        problems.push(`The tab "${plan.archiveTab}" does not match the reviewed rosters. It was left as it is.`);
    } else if (cleared) {
      problems.push(`Roster rows are already empty but the "${plan.archiveTab}" copy is missing.`);
    }

    if (problems.length) {
      throw new (saved ? SeasonPartlySavedError : LeagueSheetDriftError)(`The sheets changed after the review. ${problems.slice(0, 3).join(' ')} ${saved
        ? 'Some earlier steps may already have been saved. Please check the sheets before doing anything else.'
        : 'No changes were made to Current Rosters or Player Name History.'}`);
    }
    return { archived, updates };
  }

  async applyReset(plan: SeasonResetPlan, authorizeBeforeWrite: () => Promise<void>): Promise<void> {
    const gateway = this.gateway;
    if (!gateway.getWorkbookProperties || !gateway.duplicateSheet || !gateway.ensureColumnCount)
      throw new Error('This Sheets connection cannot run a season reset.');
    let state = await this.inspect(plan);
    if (state.archived && !state.updates.length) return;

    await authorizeBeforeWrite();
    state = await this.inspect(plan);
    await authorizeBeforeWrite(); // again after that slow read, right before the first write (AGENTS.md)

    const write = async (step: () => Promise<void>) => {
      try { await step(); }
      catch (error) {
        throw new LeagueSheetReconciliationRequiredError(
          `The season reset stopped while saving. Some changes may already have been saved. ${String(error)}`);
      }
    };
    if (!state.archived) {
      await write(() => gateway.duplicateSheet!(this.adminSpreadsheetId, ROSTERS_TAB, plan.archiveTab));
      // Proves the copy, and that nothing moved meanwhile, before anything is cleared.
      state = await this.inspect(plan, true);
      if (!state.archived)
        throw new LeagueSheetReconciliationRequiredError(`The "${plan.archiveTab}" copy could not be confirmed. Rosters were not cleared.`);
    }
    if (!state.updates.length) return;
    await write(() => gateway.ensureColumnCount!(this.adminSpreadsheetId, NAMES_TAB, 12));
    await write(() => gateway.batchUpdate(this.adminSpreadsheetId, state.updates, 'RAW'));

    const after = await this.inspect(plan, true);
    if (!after.archived || after.updates.length)
      throw new LeagueSheetReconciliationRequiredError('The season reset was sent, but the sheets do not show every change. Please check them before doing anything else.');
  }
}
