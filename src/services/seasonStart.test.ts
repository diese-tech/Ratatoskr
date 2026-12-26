import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../db/client.js';
import { enqueueLeagueJob } from '../db/repositories/leagueJobs.js';
import {
  getLeagueSeasonState, getSeasonPreview, markLeagueOffSeason, markLeagueSeasonActive,
} from '../db/repositories/leagueSeasons.js';
import { SELF_DROP_LEAGUE_STATUS, type LeagueSnapshot } from '../domain/leagueOperations.js';
import { cleanLeagueSnapshot } from './leagueOpsFixtures.test-support.js';
import { LeagueSheetInputError, type LoadedLeagueSnapshot } from './leagueSheets.js';
import { confirmSeasonStart, parsePublicSheetLink, previewSeasonStart, type SeasonStartDeps } from './seasonStart.js';

const OLD = 'old-public-sheet-id-000000';
const NEW = 'new-public-sheet-id-000000';
const ADMIN = 'admin-sheet-id-00000000000';

test('parsePublicSheetLink accepts only Google Sheets links and bare IDs', () => {
  for (const input of [NEW, `https://docs.google.com/spreadsheets/d/${NEW}/edit#gid=0`, ` <https://docs.google.com/spreadsheets/d/${NEW}> `,
    `https://docs.google.com/spreadsheets/u/0/d/${NEW}/edit?usp=sharing`, `https://docs.google.com/u/0/spreadsheets/d/${NEW}`,
    `https://docs.google.com/spreadsheets/d/${NEW}. thanks`])
    assert.equal(parsePublicSheetLink(input), NEW, input);
  for (const input of ['', 'short', `http://docs.google.com/spreadsheets/d/${NEW}`, `https://docs.google.com.evil.com/spreadsheets/d/${NEW}`,
    `https://evil.com/spreadsheets/d/${NEW}`, `https://docs.google.com@evil.com/spreadsheets/d/${NEW}`,
    `https://user:pw@docs.google.com/spreadsheets/d/${NEW}`, `https://docs.google.com:8443/spreadsheets/d/${NEW}`,
    `https://docs.gооgle.com/spreadsheets/d/${NEW}`, `https://evil.com/?u=https://docs.google.com/spreadsheets/d/${NEW}`,
    `https://docs.google.com/document/d/${NEW}`, 'https://docs.google.com/spreadsheets/d/e/2PACX-1vabcdefghijklmnop/pubhtml',
    '../../v4/spreadsheets/aaaaaaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaaaaaaa?key=1'])
    assert.equal(parsePublicSheetLink(input), undefined, input);
});

function setup(options: { closedSheet?: string } = {}) {
  const db = openDatabase(':memory:');
  markLeagueSeasonActive(db, { guildId: 'guild', seasonNumber: 1, publicSpreadsheetId: options.closedSheet ?? OLD, actorUserId: 'admin', now: new Date('2026-01-01') });
  markLeagueOffSeason(db, { guildId: 'guild', seasonNumber: 1, publicSpreadsheetId: options.closedSheet ?? OLD, actorUserId: 'admin', now: new Date('2026-06-01') });
  const world = { snapshot: cleanLeagueSnapshot() as LeagueSnapshot, title: 'Season 2 Rosters', titleError: undefined as unknown, loadError: undefined as unknown };
  const deps: SeasonStartDeps = {
    db, operationScope: {}, guildId: 'guild', freeAgentRoleId: 'fa', adminSpreadsheetId: ADMIN,
    serviceAccountEmail: 'rat@example.iam.gserviceaccount.com',
    sheetsFor: () => ({ async load() {
      if (world.loadError) throw world.loadError;
      return { snapshot: structuredClone(world.snapshot) } as LoadedLeagueSnapshot;
    } }),
    async workbookTitle() { if (world.titleError) throw world.titleError; return world.title; },
    members: { async getMembers() { return world.snapshot.discordMembers; } },
    now: () => new Date('2026-09-01'),
  };
  return { db, deps, world };
}
const input = { actorUserId: 'admin', seasonNumber: 2, publicSpreadsheetId: NEW };
const allow = { authorizeBeforeWrite: async () => {} };
const phase = (db: ReturnType<typeof openDatabase>) => getLeagueSeasonState(db, 'guild')!.phase;

test('preview saves a plan and changes no phase', async () => {
  const { db, deps, world } = setup();
  world.snapshot.names[0]!.leagueStatus = SELF_DROP_LEAGUE_STATUS;
  const preview = await previewSeasonStart(deps, input);
  assert.equal(preview.plan.rosteredPlayers, 2);
  assert.equal(preview.plan.publicTitle, 'Season 2 Rosters');
  assert.ok(preview.plan.problems.length);
  assert.deepEqual(preview.plan.suspendedOnRoster, ['One']);
  assert.deepEqual(getSeasonPreview(db, 'guild', 'admin', 'start'), { ...preview, createdAt: '2026-09-01T00:00:00.000Z' });
  assert.equal(phase(db), 'off-season');
});

test('preview refuses with a plain reason and saves nothing', async () => {
  type World = ReturnType<typeof setup>;
  const cases: Array<[RegExp, (world: World) => void, Partial<typeof input>?]> = [
    [/not in the off-season/, ({ db }) => markLeagueSeasonActive(db, { guildId: 'guild', seasonNumber: 1, publicSpreadsheetId: OLD, actorUserId: 'a', now: new Date() })],
    [/still being made/, ({ db }) => { enqueueLeagueJob(db, { guildId: 'guild', type: 'season', payload: { kind: 'remove-roles', seasonNumber: 1 }, dedupeKey: 'r' }); }],
    [/is the Admin sheet/, () => {}, { publicSpreadsheetId: ADMIN }],
    [/already closed/, () => {}, { seasonNumber: 0 }],
    [/needs its own public sheet/, () => {}, { publicSpreadsheetId: OLD }],
    [/may already be cleared/, ({ db }) => {
      const job = enqueueLeagueJob(db, { guildId: 'guild', type: 'season', payload: { kind: 'clear-rosters', seasonNumber: 1 }, dedupeKey: 'c' });
      db.prepare("UPDATE league_jobs SET status='COMPLETED' WHERE reference=?").run(job.reference);
    }, { seasonNumber: 1, publicSpreadsheetId: OLD }],
    [/as Editor/, ({ world }) => { world.titleError = { response: { status: 404 } }; }],
    [/tab is missing/, ({ world }) => { world.loadError = { status: 400 }; }],
    [/row 7 is blank\. Fix it/, ({ world }) => { world.loadError = new LeagueSheetInputError({ code: 'X', summary: 'row 7 is blank.', next: 'Fix it.' }); }],
    [/Current Rosters row 8 is partially/, ({ world }) => { world.loadError = new Error('Current Rosters row 8 is partially populated.'); }],
    [/No players are on Current Rosters/, ({ world }) => { world.snapshot.rosters = []; }],
  ];
  for (const [message, arrange, override] of cases) {
    const context = setup();
    arrange(context);
    await assert.rejects(previewSeasonStart(context.deps, { ...input, ...override }), (error: Error) => {
      assert.equal(error.name, 'LeagueMutationValidationError');
      assert.match(error.message, message);
      assert.match(error.message, /Nothing was changed\.$/);
      return true;
    });
    assert.equal(getSeasonPreview(context.db, 'guild', 'admin', 'start'), undefined);
  }
});

test('a 403 names the service account, and other errors pass through unchanged', async () => {
  const { deps, world } = setup();
  world.titleError = { status: 403 };
  await assert.rejects(previewSeasonStart(deps, input), /rat@example\.iam\.gserviceaccount\.com/);
  world.titleError = undefined;
  const throttle = new Error('member read throttled');
  deps.members.getMembers = async () => { throw throttle; };
  await assert.rejects(previewSeasonStart(deps, input), (error) => error === throttle);
});

test('confirm starts the season once', async () => {
  const { db, deps } = setup();
  assert.deepEqual(await confirmSeasonStart(deps, { ...input, ...allow }), { started: false, reason: 'no-preview' });
  await previewSeasonStart(deps, input);
  assert.deepEqual(await confirmSeasonStart(deps, { ...input, seasonNumber: 3, ...allow }), { started: false, reason: 'no-preview' });
  let activated = 0;
  const result = await confirmSeasonStart(deps, { ...input, ...allow, activate: () => { activated++; } });
  assert.equal(result.started, true);
  assert.equal(activated, 1);
  const state = getLeagueSeasonState(db, 'guild')!;
  assert.deepEqual([state.phase, state.seasonNumber, state.publicSpreadsheetId, state.startedAt],
    ['active', 2, NEW, '2026-09-01T00:00:00.000Z']);
  assert.equal(getSeasonPreview(db, 'guild', 'admin', 'start'), undefined);
  assert.deepEqual(await confirmSeasonStart(deps, { ...input, ...allow }), { started: false, reason: 'no-preview' });
});

test('confirm after the data changed saves a fresh preview and starts nothing', async () => {
  const { db, deps, world } = setup();
  const first = await previewSeasonStart(deps, input);
  world.title = 'Renamed';
  const result = await confirmSeasonStart(deps, { ...input, ...allow });
  assert.equal(result.started, false);
  assert.equal(result.started === false && result.reason, 'changed');
  assert.equal(phase(db), 'off-season');
  const saved = getSeasonPreview(db, 'guild', 'admin', 'start')!;
  assert.equal(saved.plan.publicTitle, 'Renamed');
  assert.notEqual(saved.approvalReference, first.approvalReference);
});

test('reopening the same season keeps its start date', async () => {
  const same = { actorUserId: 'admin', seasonNumber: 1, publicSpreadsheetId: OLD };
  for (const startedAt of ['2026-01-01T00:00:00.000Z', null]) {
    const { db, deps } = setup();
    db.prepare('UPDATE league_season_state SET started_at=?').run(startedAt);
    await previewSeasonStart(deps, same);
    assert.equal((await confirmSeasonStart(deps, { ...same, ...allow })).started, true);
    assert.equal(phase(db), 'active');
    assert.equal(getLeagueSeasonState(db, 'guild')!.startedAt, startedAt);
  }
});

test('failed authorization or activation changes nothing and frees the lock', async () => {
  const { db, deps } = setup();
  await previewSeasonStart(deps, input);
  await assert.rejects(confirmSeasonStart(deps, { ...input, authorizeBeforeWrite: async () => { throw new Error('no access'); } }), /no access/);
  await assert.rejects(confirmSeasonStart(deps, { ...input, ...allow, activate: () => { throw new Error('boom'); } }), /boom/);
  assert.equal(phase(db), 'off-season');
  assert.ok(getSeasonPreview(db, 'guild', 'admin', 'start'));
  assert.equal((await confirmSeasonStart(deps, { ...input, ...allow })).started, true);
});
