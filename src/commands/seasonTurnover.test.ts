import assert from 'node:assert/strict';
import test from 'node:test';
import { Collection, type ChatInputCommandInteraction } from 'discord.js';

Object.assign(process.env, { ROLE_ALLFATHER_ID: 'allfather', ROLE_AESIR_ID: 'aesir', DISCORD_TOKEN: 'test', DISCORD_CLIENT_ID: 'test', DISCORD_GUILD_ID: 'guild' });
const { openDatabase } = await import('../db/client.js');
const { handleSeasonCommand } = await import('./season.js');
const { createSqliteSeasonWorkspaceStore } = await import('../storage/index.js');
const { createSeason, getActiveSeason, setActiveSeason } = await import('../db/repositories/seasons.js');
const { getLeagueSeasonState } = await import('../db/repositories/leagueSeasons.js');
const { LeagueJobWorker } = await import('../services/leagueJobWorker.js');
const { runSeasonJob } = await import('../services/seasonJobs.js');
const { SeasonSheetsService } = await import('../services/seasonSheets.js');
const { observeLeagueMember } = await import('../services/leagueReconciliation.js');

type Rows = (string | number | boolean | null)[][];
const OLD = 'old-public-sheet-id-000000';
const NEW = 'new-public-sheet-id-000000';

function world() {
  const db = openDatabase(':memory:');
  setActiveSeason(db, 'guild', createSeason(db, { guildId: 'guild', seasonNumber: 1 }).id);
  const tabs = new Map<string, Rows>([
    ['League Teams', [['h'], ['key', 'A', 'Vanaheim', 'team', 'A VD', '', '', 'division', '', '', '', 'Yes']]],
    ['Current Rosters', [['h'], ['Vanaheim', 'A', 'team', 'A VD', 'one', 'One', 'Player']]],
    ['Player Name History', [['Discord ID'], ['one', 'One', 'One', 'Current Discord Name', 'Vanaheim', 'A', 'Player']]],
    ['Transaction History', []],
  ]);
  let failBatch = false;
  const gateway = {
    async getWorkbookProperties() { return { title: 'Season 2', sheets: [...tabs.keys()].map((title, sheetId) => ({ title, sheetId })) }; },
    async getValues(_id: string, range: string) { return structuredClone(tabs.get(/^'(.+)'!/.exec(range)?.[1] ?? '') ?? []); },
    async duplicateSheet(_id: string, source: string, title: string) { tabs.set(title, structuredClone(tabs.get(source)!)); },
    async ensureColumnCount() {},
    async batchUpdate(_id: string, updates: Array<{ range: string; values: Rows }>) {
      if (failBatch) { failBatch = false; throw new Error('Google secret detail'); }
      for (const update of updates) {
        const [, tab, letter, row] = /^'(.+)'!([A-Z])(\d+)/.exec(update.range)!;
        const target = tabs.get(tab!)![Number(row) - 5]!;
        update.values[0]!.forEach((value, index) => { target[letter!.charCodeAt(0) - 65 + index] = value; });
      }
    },
    async getSelfDropPresentation() { return { sheetId: 1, legend: '', hasRule: true }; },
  } as never;
  const held = new Set(['team', 'division', 'unrelated']);
  const staff: string[] = [];
  const discord = {
    async getMembers() { return [{ discordId: 'one', displayName: 'One', roleIds: [...held] }]; },
    async assertSeasonRoleOwnership() {},
    async removeSeasonRoles(_id: string, roles: string[], beforeWrite: () => Promise<void>) {
      await beforeWrite();
      const had = roles.some((id) => held.has(id)); roles.forEach((id) => held.delete(id));
      return had ? 'removed' as const : 'already-clear' as const;
    },
    async notifyStaff(text: string) { staff.push(text); },
  };
  let clock = new Date('2026-12-26T12:00:00Z');
  const scope = {};
  const noop = async () => {};
  const worker = new LeagueJobWorker(db, 'guild', { transaction: noop, repair: noop, 'account-replacement': noop, targeted: noop,
    panel: noop, dirty: noop, audit: noop, heartbeat: noop,
    season: (job) => runSeasonJob({ db, operationScope: scope, guildId: 'guild', payload: job.payload as never, discord,
      sheets: new SeasonSheetsService(gateway, 'admin-sheet'), authorize: async () => {}, lastAttempt: job.attemptCount >= 5 }) }, noop, () => clock);
  worker.stop(); // jobs run only when the test drains them
  let admin = true;
  const run = async (subcommand: string, options: Record<string, unknown> = {}) => {
    const replies: string[] = [];
    const say = async (value: string | { content: string }) => { replies.push(typeof value === 'string' ? value : value.content); };
    await handleSeasonCommand({
      user: { id: 'staff' }, guildId: 'guild',
      guild: { id: 'guild', channels: { fetch: noop, cache: new Collection() },
        members: { fetch: async () => ({ roles: { cache: new Collection(admin ? [['aesir', {}]] : []) } }) } },
      options: { getSubcommand: () => subcommand, getInteger: (name: string) => options[name] ?? null,
        getBoolean: (name: string) => options[name] ?? null, getString: (name: string) => options[name] ?? null },
      reply: say, editReply: say, deferReply: noop,
    } as unknown as ChatInputCommandInteraction, createSqliteSeasonWorkspaceStore(db), { db, operationScope: scope, now: () => clock,
      connect: () => ({ gateway, config: { adminSpreadsheetId: 'admin-sheet', publicSpreadsheetId: OLD }, discord, freeAgentRoleId: 'fa', worker }) });
    return replies.join('\n');
  };
  const drain = async () => {
    clock = new Date(clock.getTime() + 600_000);
    (worker as unknown as { stopped: boolean }).stopped = false;
    await worker.drain();
    worker.stop();
  };
  return { db, tabs, held, staff, worker, run, drain, setAdmin: (value: boolean) => { admin = value; }, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); },
    failNextBatch: () => { failBatch = true; } };
}
const jobs = (w: ReturnType<typeof world>) => w.db.prepare(`SELECT status FROM league_jobs WHERE type='season' ORDER BY sequence`).all() as Array<{ status: string }>;

test('a season closes, clears and removes roles only after each preview is confirmed', async () => {
  const w = world();
  assert.match(await w.run('clear-rosters', { confirm: true }), /only works in the off-season/);
  assert.match(await w.run('close'), /Close season 1\?/);
  assert.equal(getLeagueSeasonState(w.db, 'guild'), undefined);
  assert.match(await w.run('close', { number: 2, confirm: true }), /not the active season/);
  assert.match(await w.run('close', { number: 1, confirm: true }), /Season 1 is closed/);
  assert.equal(getActiveSeason(w.db, 'guild'), undefined);
  assert.equal(observeLeagueMember(w.db, w.worker, null, 'one'), false);

  // Confirming without having read a preview only shows the preview.
  assert.match(await w.run('clear-rosters', { confirm: true }), /Nothing was approved yet[\s\S]*Copy 1 Current Rosters/);
  assert.equal(jobs(w).length, 0);
  w.failNextBatch();
  assert.match(await w.run('clear-rosters', { confirm: true }), /Approved/);
  assert.match(await w.run('clear-rosters', { confirm: true }), /already approved/);
  await w.drain(); // Google fails after the copy was made
  assert.deepEqual(jobs(w).map((job) => job.status), ['RETRYING']);
  assert.match(await w.run('remove-roles', { free_agents: false }), /still running/);
  await w.drain();
  assert.deepEqual(jobs(w).map((job) => job.status), ['COMPLETED']);
  assert.equal(w.tabs.get('S1 Rosters')![1]![4], 'one');
  assert.ok(w.tabs.get('Current Rosters')![1]!.every((cell) => cell === ''));
  assert.deepEqual([5, 6, 11].map((column) => w.tabs.get('Player Name History')![1]![column]), ['', 'Inactive', 'S1']);
  assert.ok(!w.staff.join().includes('secret'));

  // New names typed in later can never be cleared by a second run.
  assert.match(await w.run('clear-rosters', { confirm: true }), /already (?:approved|cleared)/);
  assert.match(await w.run('clear-rosters'), /already cleared/);

  assert.match(await w.run('remove-roles', { free_agents: false }), /from 1 members/);
  // A different Free Agent choice is a different approval.
  assert.match(await w.run('remove-roles', { free_agents: true, confirm: true }), /Nothing was approved yet/);
  assert.match(await w.run('remove-roles', { free_agents: true, confirm: true }), /Approved/);
  await w.drain();
  assert.deepEqual([...w.held], ['unrelated']);
  assert.match(await w.run('status'), /Off-season[\s\S]*Clear rosters: Finished[\s\S]*Remove roles: Finished/);
});

test('an old review expires and lost access stops an approval', async () => {
  const w = world();
  await w.run('close', { number: 1, confirm: true });
  await w.run('remove-roles', { free_agents: false });
  w.advance(31 * 60_000);
  assert.match(await w.run('remove-roles', { free_agents: false, confirm: true }), /Nothing was approved yet/);
  w.setAdmin(false);
  assert.match(await w.run('remove-roles', { free_agents: false, confirm: true }), /do not have permission/);
  assert.equal(jobs(w).length, 0);
});

test('reopening the season just closed restores its record; a bad link changes nothing', async () => {
  const w = world();
  await w.run('close', { number: 1, confirm: true });
  assert.match(await w.run('start', { number: 1, public_sheet: 'https://evil.example/spreadsheets/d/x' }), /not a Google Sheets link/);
  assert.equal(getLeagueSeasonState(w.db, 'guild')?.phase, 'off-season');
  assert.match(await w.run('start', { number: 2, public_sheet: OLD }), /own public sheet/);
  setActiveSeason(w.db, 'guild', createSeason(w.db, { guildId: 'guild', seasonNumber: 3 }).id);
  assert.match(await w.run('start', { number: 2, public_sheet: NEW }), /Season 3 is the active season/);
  w.tabs.set("Vanaheim", [[]]);
  const undo = { number: 1, public_sheet: OLD };
  assert.match(await w.run('start', undo), /Start season 1\?[\s\S]*Season 3 was already created/);
  assert.match(await w.run('start', { ...undo, confirm: true }), /Season 1 has started/);
  assert.equal(getActiveSeason(w.db, 'guild')?.seasonNumber, 1);
  assert.equal(getActiveSeason(w.db, 'guild')?.archivedAt, null);
  assert.equal(getLeagueSeasonState(w.db, 'guild')?.phase, 'active');
});

test('a leftover copy that differs is reported at the preview, not after approval', async () => {
  const w = world();
  await w.run('close', { number: 1, confirm: true });
  w.tabs.set('S1 Rosters', [['h'], ['Vanaheim', 'A', 'team', 'A VD', 'old', 'Old', 'Player']]);
  assert.match(await w.run('clear-rosters'), /Rename that tab/);
  w.tabs.delete('S1 Rosters');
  assert.match(await w.run('clear-rosters'), /now lists: One/);
});

test('a clear that was partly saved can never be undone by reopening the season', async () => {
  const w = world();
  await w.run('close', { number: 1, confirm: true });
  await w.run('clear-rosters');
  await w.run('clear-rosters', { confirm: true });
  w.failNextBatch();
  await w.drain(); // the copy is saved, then Google fails
  w.tabs.get('Current Rosters')!.push(['Vanaheim', 'A', 'team', 'A VD', 'two', 'Two', 'Player']);
  await w.drain();
  assert.deepEqual(jobs(w).map((job) => job.status), ['BLOCKED_REVIEW']); // only the copy exists, nothing was cleared
  w.tabs.get('Current Rosters')!.pop();
  w.tabs.get('Current Rosters')![1] = Array(10).fill('');
  w.db.prepare(`UPDATE league_jobs SET status='QUEUED' WHERE type='season'`).run();
  w.tabs.get('Current Rosters')!.push(['Vanaheim', 'A', 'team', 'A VD', 'new', 'New', 'Player']);
  await w.drain();
  assert.deepEqual(jobs(w).map((job) => job.status), ['RECONCILIATION_REQUIRED']);
  assert.match(await w.run('start', { number: 1, public_sheet: OLD }), /may already be cleared/);
  assert.match(w.staff.at(-1)!, /may already have been saved/);
});
