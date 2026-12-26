import assert from 'node:assert/strict';
import test from 'node:test';
import { LeagueMutationValidationError, SELF_DROP_LEAGUE_STATUS } from './leagueOperations.js';
import { buildSeasonResetPlan } from './seasonReset.js';

const header = (seasons = '') => ['Discord ID', 'Name', '', 'Name Status', 'Division', 'Franchise', 'League Status', '', '', '', '', seasons];
const name = (id: string, franchise: string, status: string, seasons = '', nameStatus = 'Current Discord Name') =>
  [id, `p${id}`, '', nameStatus, 'Asgard', franchise, status, '', '', '', '', seasons];

test('first season tags every current name and only deactivates active players', () => {
  const plan = buildSeasonResetPlan({ seasonNumber: 1, startedAt: null, history: [],
    rosters: [['h'], ['Asgard', 'F', 'r', 'T', '1', 'p1', 'Player'], [], ['Asgard', 'F', 'r', 'T', '2', 'p2', 'Captain']],
    names: [header(), name('1', 'F', 'Player'), [], name('3', '', 'Inactive'), name('4', '', SELF_DROP_LEAGUE_STATUS),
      name('1', '', 'Player', '', 'Previous Name')] });
  assert.equal(plan.archiveTab, 'S1 Rosters');
  assert.deepEqual(plan.rosterRows.map((row) => [row.sheetRow, row.before.length]), [[6, 10], [8, 10]]);
  assert.deepEqual(plan.nameRows.map((row) => [row.sheetRow, row.statusAfter, row.seasonsAfter]), [
    [6, ['', 'Inactive'], 'S1'],
    [8, ['', 'Inactive'], 'S1'],
    [9, ['', SELF_DROP_LEAGUE_STATUS], 'S1'],
  ]);
  assert.equal(plan.stampedPlayers, 3);
});

test('a later season tags active players and mid-season leavers, using the New York date', () => {
  const history = (id: string, date: string) => ['ref', '', date, '', '', '', id];
  const plan = buildSeasonResetPlan({ seasonNumber: 3, startedAt: '2026-03-02T02:00:00Z', // March 1 in New York
    rosters: [['h']],
    names: [header('Seasons'), name('1', '', 'Free Agent', 'S2, S1'), name('2', '', 'Inactive', 'S2'),
      name('3', '', 'Inactive', 'S1'), name('4', '', SELF_DROP_LEAGUE_STATUS), name('5', '', 'Inactive', 'S3')],
    history: [history('2', '2026-03-01'), history('3', '2026-02-28')] });
  assert.deepEqual(plan.nameRows.map((row) => [row.discordId, row.seasonsAfter]), [['1', 'S1, S2, S3'], ['2', 'S2, S3']]);
  assert.equal(plan.stampedPlayers, 2);
});

test('refuses unexpected column L contents and duplicate current names', () => {
  const build = (names: string[][]) => () => buildSeasonResetPlan({ seasonNumber: 1, startedAt: null, rosters: [], history: [], names });
  for (const names of [
    [header('Notes')],
    [header(), name('1', '', 'Player', 'S1')],
    [header('Seasons'), name('1', '', 'Inactive', 'captain', 'Previous Name')],
    [header(), name('1', '', 'Player'), name('1', '', 'Inactive')],
  ]) assert.throws(build(names), (error) => error instanceof LeagueMutationValidationError && /Nothing was changed/.test(error.message));
  assert.throws(build([header('Seasons'), name('1', '', 'Player', 'S1; S2')]), /row 6/);
});

test('earlier seasons follow a player whose name row was replaced, without an unreadable list blocking on the wrong row', () => {
  const plan = buildSeasonResetPlan({ seasonNumber: 2, startedAt: '2026-09-01T12:00:00Z', rosters: [['h']], history: [], names: [
    ['h', '', '', '', '', '', '', '', '', '', '', 'Seasons'],
    ['1', 'New', 'Old', 'Previous Name', '', '', '', '', '', '', '', 'S1'],
    ['1', 'New', 'New', 'Current Discord Name', '', 'F', 'Player'],
  ] });
  assert.deepEqual(plan.nameRows.map((row) => [row.sheetRow, row.seasonsAfter]), [[7, 'S1, S2']]);
});
