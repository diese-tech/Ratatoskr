import { MessageFlags, type Interaction } from 'discord.js';
import { isActionId } from 'fluxcord';
import type Database from 'better-sqlite3';
import { listIncompleteLeagueAuditRepairs } from '../db/repositories/leagueAuditRepairs.js';
import { listUnfinishedLeagueMutationJobs } from '../db/repositories/leagueJobs.js';
import {
  getLeagueTransaction,
  hasPendingLeagueDeliveries,
  listInterruptedLeagueTransactions,
  listLeagueMutationProblems,
  listPendingLeagueAnnouncements,
  resolveOpenLeagueReconciliationTickets,
} from '../db/repositories/leagueOperations.js';
import { clearSeasonPreviews, isLeagueOffSeason, markLeagueOffSeason } from '../db/repositories/leagueSeasons.js';
import { acquireLeagueTransaction } from './leagueOperationCoordinator.js';

const IN_PROGRESS = ['QUEUED', 'RETRYING', 'LOADING', 'VALIDATING', 'APPLYING', 'VERIFYING', 'RECONCILIATION_REQUIRED'];
const CHANGED = 'The active season changed while Rat was closing it. Nothing was changed. Check /season status.';

function closeBlockers(db: Database.Database, guildId: string): { blockers: string[]; manual: Array<{ reference: string; text: string }> } {
  // Keyed by reference so one saved action is only listed once.
  const found = new Map<string, string>();
  const add = (reference: string, text: string) => {
    if (!found.has(reference)) found.set(reference, `${text} (reference ${reference}).`);
  };
  const seasonJobs = db.prepare(`SELECT reference,status FROM league_jobs WHERE guild_id=? AND type='season'
    AND dismissed_at IS NULL`).all(guildId) as Array<{ reference: string; status: string }>;
  for (const job of [...listUnfinishedLeagueMutationJobs(db, guildId), ...seasonJobs])
    if (IN_PROGRESS.includes(job.status))
      add(job.reference, job.status === 'RECONCILIATION_REQUIRED'
        ? 'A saved change needs a staff check' : 'A saved change is still waiting or running');
  for (const reference of listLeagueMutationProblems(db, guildId)) add(reference, 'A saved change needs a staff check');
  if (hasPendingLeagueDeliveries(db, guildId))
    for (const item of listPendingLeagueAnnouncements(db))
      if (item.guildId === guildId) add(item.reference, 'A league announcement has not been posted yet');
  for (const item of listInterruptedLeagueTransactions(db))
    if (item.guildId === guildId && (item.status === 'applying_discord' || item.status === 'applying_sheets'))
      add(item.reference, 'A player change is not finished');
  for (const repair of listIncompleteLeagueAuditRepairs(db))
    if (repair.guildId === guildId) add(repair.reference, 'A roster fix is not finished');
  // Interrupted player changes have no recovery in League tools, so only a person can say they were checked.
  const manual = [...found.keys()].filter((reference) => getLeagueTransaction(db, reference)?.status === 'reconciliation_required');
  return { manual: manual.map((reference) => ({ reference, text: found.get(reference)! })),
    blockers: [...found].filter(([reference]) => !manual.includes(reference)).map(([, text]) => text) };
}

/** Disconnects Rat from the rosters. Keeps all history; only current checks and unused reviews are cleared. */
export async function closeLeagueForSeason(input: {
  db: Database.Database;
  operationScope: object;
  guildId: string;
  seasonNumber: number;
  actorUserId: string;
  publicSpreadsheetId: string;
  now: Date;
  archive?: () => boolean;
  /** An admin confirmed that interrupted player changes were checked by hand. Their records are kept. */
  checkedByHand?: boolean;
}): Promise<{ closed: true } | { closed: false; blockers: string[]; canConfirmByHand?: boolean }> {
  const { db, guildId } = input;
  const release = await acquireLeagueTransaction(input.operationScope, guildId);
  try {
    const { blockers, manual } = closeBlockers(db, guildId);
    if (blockers.length || (manual.length && !input.checkedByHand))
      return { closed: false, blockers: [...blockers, ...(input.checkedByHand ? [] : manual.map((item) => item.text))], canConfirmByHand: !blockers.length };
    const changed = new Error(CHANGED);
    try {
      db.transaction(() => {
        if (input.archive && !input.archive()) throw changed;
        markLeagueOffSeason(db, input);
        // Kept as history, but no longer unfinished work for this or any later season.
        for (const { reference } of manual) {
          db.prepare('INSERT INTO league_transaction_checks VALUES (?,?,?,?)')
            .run(reference, guildId, input.actorUserId, input.now.toISOString());
          db.prepare('UPDATE league_jobs SET dismissed_at=? WHERE reference=? AND guild_id=? AND dismissed_at IS NULL')
            .run(input.now.toISOString(), reference, guildId);
        }
        clearSeasonPreviews(db, guildId);
        for (const table of ['league_findings', 'league_verified_members', 'league_transaction_previews'])
          db.prepare(`DELETE FROM ${table} WHERE guild_id=?`).run(guildId);
        resolveOpenLeagueReconciliationTickets(db, guildId);
        db.prepare(`UPDATE league_jobs SET dismissed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE guild_id=? AND dismissed_at IS NULL AND status IN ('BLOCKED_REVIEW','FAILED')`).run(guildId);
        db.prepare(`UPDATE league_jobs SET status='COMPLETED', completed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          dedupe_key=reference, result_json='{"skipped":"off-season"}'
          WHERE guild_id=? AND type IN ('dirty','targeted','audit') AND status IN ('QUEUED','RETRYING')`).run(guildId);
        db.prepare('UPDATE league_reinstatement_reviews SET cancelled=1 WHERE guild_id=? AND job_reference IS NULL')
          .run(guildId);
      })();
    } catch (error) {
      if (error === changed) return { closed: false, blockers: [CHANGED] };
      throw error;
    }
    return { closed: true };
  } finally {
    release();
  }
}

const OFF_SEASON_REPLY = 'It is the off-season, so rosters are not connected. No changes were made. An admin can reconnect them with /season start once the new season’s sheets are ready.';
const LEAGUE_CONTROLS = ['league-ops:', 'league-audit:', 'league-recovery:', 'reinstate:'];

/** Answers league roster tools during the off-season. Every other interaction is left alone. */
export async function replyIfOffSeason(interaction: Interaction, db: Database.Database): Promise<boolean> {
  if (!interaction.guildId || !isLeagueOffSeason(db, interaction.guildId)) return false;
  if (interaction.isAutocomplete()) {
    if (interaction.commandName !== 'transaction') return false;
    await interaction.respond([]);
    return true;
  }
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName !== 'transaction') return false;
  } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
    // Only the league roster tools use fluxcord action IDs.
    const id = interaction.customId;
    if (!LEAGUE_CONTROLS.some(prefix => id.startsWith(prefix)) && !isActionId(id)) return false;
  } else return false;
  await interaction.reply({ content: OFF_SEASON_REPLY, flags: MessageFlags.Ephemeral });
  return true;
}
