import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SeasonJobPayload, SeasonResetPlan, SeasonRolePlan, SeasonStartPlan } from '../../domain/seasonPlans.js';
import { getLeagueJob, type LeagueJob, type LeagueJobStatus } from './leagueJobs.js';

export type LeagueSeasonState = {
  phase: 'active' | 'off-season';
  seasonNumber: number;
  /** Connected public roster sheet; during the off-season, the closed season's sheet. */
  publicSpreadsheetId: string;
  startedAt: string | null;
  changedBy: string;
  changedAt: string;
};
type StateRow = {
  phase: LeagueSeasonState['phase']; season_number: number; public_spreadsheet_id: string;
  started_at: string | null; changed_by: string; changed_at: string;
};

export function getLeagueSeasonState(db: Database.Database, guildId: string): LeagueSeasonState | undefined {
  const row = db.prepare('SELECT * FROM league_season_state WHERE guild_id=?').get(guildId) as StateRow | undefined;
  return row && { phase: row.phase, seasonNumber: row.season_number, publicSpreadsheetId: row.public_spreadsheet_id,
    startedAt: row.started_at, changedBy: row.changed_by, changedAt: row.changed_at };
}

export function isLeagueOffSeason(db: Database.Database, guildId: string): boolean {
  return getLeagueSeasonState(db, guildId)?.phase === 'off-season';
}

type Change = { guildId: string; seasonNumber: number; publicSpreadsheetId: string; actorUserId: string; now: Date };

/** Keeps the season's start date: clearing the rosters needs it to work out who played. */
export function markLeagueOffSeason(db: Database.Database, input: Change): void {
  db.prepare(`INSERT INTO league_season_state VALUES (?,'off-season',?,?,NULL,?,?)
    ON CONFLICT(guild_id) DO UPDATE SET phase='off-season', season_number=excluded.season_number,
      public_spreadsheet_id=excluded.public_spreadsheet_id, changed_by=excluded.changed_by, changed_at=excluded.changed_at`)
    .run(input.guildId, input.seasonNumber, input.publicSpreadsheetId, input.actorUserId, input.now.toISOString());
}

export function markLeagueSeasonActive(db: Database.Database, input: Change): void {
  const at = input.now.toISOString();
  // Stopped steps belong to the closed season; the start check has already read everything fresh.
  db.prepare(`UPDATE league_jobs SET dismissed_at=? WHERE guild_id=? AND type='season' AND dismissed_at IS NULL
    AND status IN ('BLOCKED_REVIEW','FAILED','RECONCILIATION_REQUIRED')`).run(at, input.guildId);
  // League Status must say it is checking, not repeat last season's result.
  db.prepare('UPDATE league_audit_cards SET last_full_at=NULL, last_clean_full_at=NULL WHERE guild_id=?').run(input.guildId);
  db.prepare(`INSERT INTO league_season_state VALUES (?,'active',?,?,?,?,?)
    ON CONFLICT(guild_id) DO UPDATE SET phase='active', season_number=excluded.season_number,
      public_spreadsheet_id=excluded.public_spreadsheet_id, started_at=excluded.started_at,
      changed_by=excluded.changed_by, changed_at=excluded.changed_at`)
    .run(input.guildId, input.seasonNumber, input.publicSpreadsheetId, at, input.actorUserId, at);
}

/** Every sheets client uses this, so a new season's sheet applies at once without a restart. */
export function connectedSheetsConfig<T extends { publicSpreadsheetId: string }>(
  db: Database.Database, guildId: string, config: T,
): T {
  return { ...config, get publicSpreadsheetId() {
    return getLeagueSeasonState(db, guildId)?.publicSpreadsheetId ?? config.publicSpreadsheetId;
  } };
}

type SeasonPlans = { 'clear-rosters': SeasonResetPlan; 'remove-roles': SeasonRolePlan; start: SeasonStartPlan };
export type SeasonPreviewKind = keyof SeasonPlans;

export function saveSeasonPreview<K extends SeasonPreviewKind>(db: Database.Database, input: {
  guildId: string; actorUserId: string; kind: K; plan: SeasonPlans[K]; now: Date;
}): string {
  const reference = randomUUID();
  db.prepare(`INSERT INTO league_season_previews VALUES (?,?,?,?,?,?)
    ON CONFLICT(guild_id,actor_user_id,kind) DO UPDATE SET approval_reference=excluded.approval_reference,
      plan_json=excluded.plan_json, created_at=excluded.created_at`)
    .run(input.guildId, input.actorUserId, input.kind, reference, JSON.stringify(input.plan), input.now.toISOString());
  return reference;
}

export function getSeasonPreview<K extends SeasonPreviewKind>(
  db: Database.Database, guildId: string, actorUserId: string, kind: K,
): { approvalReference: string; plan: SeasonPlans[K]; createdAt: string } | undefined {
  const row = db.prepare('SELECT approval_reference,plan_json,created_at FROM league_season_previews WHERE guild_id=? AND actor_user_id=? AND kind=?')
    .get(guildId, actorUserId, kind) as { approval_reference: string; plan_json: string; created_at: string } | undefined;
  return row && { approvalReference: row.approval_reference, plan: JSON.parse(row.plan_json) as SeasonPlans[K], createdAt: row.created_at };
}

/** Old reviews must never be confirmable after the season changes phase. */
export function clearSeasonPreviews(db: Database.Database, guildId: string): void {
  db.prepare('DELETE FROM league_season_previews WHERE guild_id=?').run(guildId);
}

export function latestSeasonJob(db: Database.Database, guildId: string, kind: SeasonJobPayload['kind'], seasonNumber: number): LeagueJob | undefined {
  const row = db.prepare(`SELECT reference FROM league_jobs WHERE guild_id=? AND type='season'
    AND json_extract(payload_json,'$.kind')=? AND json_extract(payload_json,'$.seasonNumber')=?
    ORDER BY sequence DESC LIMIT 1`).get(guildId, kind, seasonNumber) as { reference: string } | undefined;
  return row && getLeagueJob(db, row.reference);
}

export function hasSeasonJob(db: Database.Database, guildId: string, kind: SeasonJobPayload['kind'], seasonNumber: number, statuses: LeagueJobStatus[]): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM league_jobs WHERE guild_id=? AND type='season'
    AND json_extract(payload_json,'$.kind')=? AND json_extract(payload_json,'$.seasonNumber')=?
    AND status IN (SELECT value FROM json_each(?)) LIMIT 1`).get(guildId, kind, seasonNumber, JSON.stringify(statuses)));
}

export function hasRunningSeasonJob(db: Database.Database, guildId: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM league_jobs WHERE guild_id=? AND type='season'
    AND status IN ('QUEUED','RETRYING','LOADING','VALIDATING','APPLYING','VERIFYING') LIMIT 1`).get(guildId));
}
