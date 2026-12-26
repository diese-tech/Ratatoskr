import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../client.js';
import { enqueueLeagueJob } from './leagueJobs.js';
import {
  clearSeasonPreviews, connectedSheetsConfig, getLeagueSeasonState, getSeasonPreview, hasRunningSeasonJob,
  isLeagueOffSeason, latestSeasonJob, markLeagueOffSeason, markLeagueSeasonActive, saveSeasonPreview,
} from './leagueSeasons.js';

const change = { guildId: 'guild', seasonNumber: 1, publicSpreadsheetId: 'sheet-1', actorUserId: 'admin', now: new Date('2026-01-01') };

test('season state round trips and closing keeps the start date', () => {
  const db = openDatabase(':memory:');
  assert.equal(getLeagueSeasonState(db, 'guild'), undefined);
  assert.equal(isLeagueOffSeason(db, 'guild'), false);
  markLeagueSeasonActive(db, change);
  markLeagueOffSeason(db, { ...change, actorUserId: 'other', now: new Date('2026-06-01') });
  assert.deepEqual(getLeagueSeasonState(db, 'guild'), {
    phase: 'off-season', seasonNumber: 1, publicSpreadsheetId: 'sheet-1', startedAt: '2026-01-01T00:00:00.000Z',
    changedBy: 'other', changedAt: '2026-06-01T00:00:00.000Z',
  });
  assert.equal(isLeagueOffSeason(db, 'guild'), true);
  db.close();
});

test('connectedSheetsConfig follows the connected sheet on the same object', () => {
  const db = openDatabase(':memory:');
  const config = connectedSheetsConfig(db, 'guild', { adminSpreadsheetId: 'admin', publicSpreadsheetId: 'configured' });
  assert.equal(config.publicSpreadsheetId, 'configured');
  markLeagueSeasonActive(db, change);
  assert.equal(config.publicSpreadsheetId, 'sheet-1');
  markLeagueSeasonActive(db, { ...change, seasonNumber: 2, publicSpreadsheetId: 'sheet-2' });
  assert.equal(config.publicSpreadsheetId, 'sheet-2');
  assert.equal(config.adminSpreadsheetId, 'admin');
  db.close();
});

test('a replaced preview gets a new reference and clearing is guild scoped', () => {
  const db = openDatabase(':memory:');
  const plan = { seasonNumber: 2, publicSpreadsheetId: 'sheet-2', publicTitle: 'T', rosteredPlayers: 1, freeAgents: 0, problems: [], suspendedOnRoster: [] };
  const save = (guildId: string) => saveSeasonPreview(db, { guildId, actorUserId: 'admin', kind: 'start', plan, now: new Date() });
  const first = save('guild');
  const second = save('guild');
  assert.notEqual(first, second);
  const { createdAt, ...saved } = getSeasonPreview(db, 'guild', 'admin', 'start')!;
  assert.ok(Date.parse(createdAt));
  assert.deepEqual(saved, { approvalReference: second, plan });
  save('other');
  clearSeasonPreviews(db, 'guild');
  assert.equal(getSeasonPreview(db, 'guild', 'admin', 'start'), undefined);
  assert.ok(getSeasonPreview(db, 'other', 'admin', 'start'));
  db.close();
});

test('latest and running season jobs', () => {
  const db = openDatabase(':memory:');
  const enqueue = (dedupeKey: string, seasonNumber = 1) => enqueueLeagueJob(db, {
    guildId: 'guild', type: 'season', payload: { kind: 'clear-rosters', seasonNumber }, dedupeKey,
  });
  assert.equal(hasRunningSeasonJob(db, 'guild'), false);
  enqueue('a');
  const latest = enqueue('b');
  enqueue('c', 2);
  assert.equal(latestSeasonJob(db, 'guild', 'clear-rosters', 1)?.reference, latest.reference);
  assert.equal(latestSeasonJob(db, 'guild', 'remove-roles', 1), undefined);
  assert.equal(latestSeasonJob(db, 'other', 'clear-rosters', 1), undefined);
  assert.equal(hasRunningSeasonJob(db, 'guild'), true);
  assert.equal(hasRunningSeasonJob(db, 'other'), false);
  db.prepare("UPDATE league_jobs SET status='COMPLETED'").run();
  assert.equal(hasRunningSeasonJob(db, 'guild'), false);
  db.close();
});

test('starting a season forgets last season\'s check time, so League Status says it is checking', () => {
  const db = openDatabase(':memory:');
  db.pragma('ignore_check_constraints = ON');
  const columns = db.prepare("SELECT name, \"notnull\" required FROM pragma_table_info('league_audit_cards')").all() as Array<{ name: string; required: number }>;
  const values = Object.fromEntries(columns.map(({ name, required }) => [name, required ? 'x' : null]));
  Object.assign(values, { guild_id: 'guild', last_full_at: '2026-01-01', last_clean_full_at: '2026-01-01' });
  db.prepare(`INSERT INTO league_audit_cards (${Object.keys(values).join()}) VALUES (${Object.keys(values).map((key) => `@${key}`).join()})`).run(values);
  markLeagueSeasonActive(db, { guildId: 'guild', seasonNumber: 2, publicSpreadsheetId: 's', actorUserId: 'a', now: new Date() });
  assert.deepEqual(db.prepare('SELECT last_full_at a,last_clean_full_at b FROM league_audit_cards').get(), { a: null, b: null });
  db.close();
});
