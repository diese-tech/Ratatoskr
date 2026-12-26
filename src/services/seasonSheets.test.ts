import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLeagueSheetsReadSchedule,
  createScheduledLeagueSheetsGateway,
  LeagueSheetDriftError,
  LeagueSheetReconciliationRequiredError,
  type LeagueSheetsGateway,
  type SheetValueUpdate,
} from './leagueSheets.js';
import { SeasonSheetsService } from './seasonSheets.js';

type Rows = (string | number | boolean | null)[][];
type Crash = 'after-duplicate' | 'before-batch' | 'after-batch';

class FakeGateway implements LeagueSheetsGateway {
  tabs = new Map<string, Rows>([
    ['Current Rosters', [['header'], ['Asgard', 'F', 'r', 'T', '1', 'p1', 'Player'], [], ['Asgard', 'F', 'r', 'T', '2', 'p2', 'Captain']]],
    ['Player Name History', [['Discord ID'], ['1', 'p1', '', 'Current Discord Name', 'Asgard', 'F', 'Player'],
      ['2', 'p2', '', 'Current Discord Name', 'Asgard', 'F', 'Captain']]],
    ['Transaction History', []],
  ]);
  writes: string[] = [];
  crash: Crash | null = null;
  columns = 11;
  private boom(point: Crash) {
    if (this.crash === point) { this.crash = null; throw new Error('crash'); }
  }
  async getWorkbookProperties() {
    return { title: 'Admin', sheets: [...this.tabs.keys()].map((title, sheetId) => ({ title, sheetId })) };
  }
  async getValues(_id: string, range: string) {
    const rows = this.tabs.get(/^'(.+)'!/.exec(range)![1]!);
    assert.ok(rows, `missing tab for ${range}`);
    return structuredClone(rows);
  }
  async duplicateSheet(_id: string, source: string, title: string) {
    assert.ok(!this.tabs.has(title), 'duplicate tab name');
    this.writes.push('duplicate');
    this.tabs.set(title, structuredClone(this.tabs.get(source)!));
    this.boom('after-duplicate');
  }
  async ensureColumnCount(_id: string, _title: string, count: number) {
    if (this.columns < count) { this.writes.push('columns'); this.columns = count; }
  }
  async batchUpdate(_id: string, updates: SheetValueUpdate[]) {
    this.boom('before-batch');
    this.writes.push('batch');
    for (const update of updates) {
      const [, tab, letter, row] = /^'(.+)'!([A-Z])(\d+)/.exec(update.range)!;
      const rows = this.tabs.get(tab!)!;
      const column = letter!.charCodeAt(0) - 65;
      const target = rows[Number(row) - 5]!;
      update.values[0]!.forEach((value, index) => {
        while (target.length < column + index) target.push('');
        target[column + index] = value;
      });
    }
    this.boom('after-batch');
  }
  async append() { assert.fail('unused'); }
  async getSelfDropPresentation(): Promise<never> { throw new Error('unused'); }
  async ensureSelfDropPresentation() { assert.fail('unused'); }
}

async function setup() {
  const gateway = new FakeGateway();
  const service = new SeasonSheetsService(gateway, 'admin');
  return { gateway, service, plan: await service.previewReset({ seasonNumber: 1, startedAt: null }) };
}
const allow = async () => {};

test('applies the reset once and a rerun writes nothing', async () => {
  const { gateway, service, plan } = await setup();
  const original = structuredClone(gateway.tabs.get('Current Rosters'));
  let writesAtApproval = -1;
  await service.applyReset(plan, async () => { writesAtApproval = gateway.writes.length; });
  assert.equal(writesAtApproval, 0);
  assert.deepEqual(gateway.writes, ['duplicate', 'columns', 'batch']);
  assert.deepEqual(gateway.tabs.get('S1 Rosters'), original);
  assert.ok(gateway.tabs.get('Current Rosters')!.slice(1).every((row) => row.every((cell) => cell === '')));
  const names = gateway.tabs.get('Player Name History')!;
  assert.equal(names[0]![11], 'Seasons');
  assert.deepEqual([names[1]![5], names[1]![6], names[1]![11]], ['', 'Inactive', 'S1']);

  await service.applyReset(plan, async () => assert.fail('nothing left to approve'));
  assert.equal(gateway.writes.length, 3);
});

for (const crash of ['after-duplicate', 'before-batch', 'after-batch'] as const) {
  test(`resumes after a crash ${crash}`, async () => {
    const { gateway, service, plan } = await setup();
    gateway.crash = crash;
    await assert.rejects(service.applyReset(plan, allow), LeagueSheetReconciliationRequiredError);
    await service.applyReset(plan, allow);
    assert.equal(gateway.writes.filter((write) => write === 'duplicate').length, 1);
    assert.equal(gateway.writes.filter((write) => write === 'batch').length, 1);
    assert.equal(gateway.tabs.get('Player Name History')![2]![11], 'S1');
  });
}

test('refuses changed sheets and a mismatched copy without writing', async () => {
  const changes: Array<(gateway: FakeGateway) => void> = [
    (gateway) => { gateway.tabs.get('Current Rosters')![1]![5] = 'other'; },
    (gateway) => { gateway.tabs.get('Current Rosters')!.push(['Asgard', 'F', 'r', 'T', '3', 'p3', 'Player']); },
    (gateway) => { gateway.tabs.get('Player Name History')![1]![6] = 'Free Agent'; },
    (gateway) => { gateway.tabs.get('Current Rosters')![1] = []; },
    (gateway) => { gateway.tabs.set('S1 Rosters', [['header'], ['old']]); },
  ];
  for (const change of changes) {
    const { gateway, service, plan } = await setup();
    change(gateway);
    await assert.rejects(service.applyReset(plan, allow), LeagueSheetDriftError);
    assert.deepEqual(gateway.writes, []);
  }
});

test('a change made during approval is refused before any write', async () => {
  const { gateway, service, plan } = await setup();
  await assert.rejects(service.applyReset(plan, async () => { gateway.tabs.get('Current Rosters')![1]![5] = 'other'; }),
    /No changes were made/);
  assert.deepEqual(gateway.writes, []);
});

test('the gateway copies a tab to the end and widens only a narrow grid', async () => {
  const posts: unknown[] = [];
  const gateway = createScheduledLeagueSheetsGateway(
    createLeagueSheetsReadSchedule({ now: () => 0, wait: async () => {} }),
    async <T>(options: { method?: string; data?: unknown }) => {
      if (options.method === 'POST') posts.push(options.data);
      return { properties: { title: 'A' }, sheets: [{ properties: { sheetId: 7, title: 'Names', gridProperties: { columnCount: 11 } } }] } as T;
    });
  await gateway.duplicateSheet!('id', 'Names', 'Copy');
  await gateway.ensureColumnCount!('id', 'Names', 12);
  await gateway.ensureColumnCount!('id', 'Names', 11);
  assert.deepEqual(posts, [
    { requests: [{ duplicateSheet: { sourceSheetId: 7, newSheetName: 'Copy', insertSheetIndex: 1 } }] },
    { requests: [{ appendDimension: { sheetId: 7, dimension: 'COLUMNS', length: 1 } }] },
  ]);
});

test('access lost during the last sheet read stops the reset before any write', async () => {
  const gateway = new FakeGateway();
  const service = new SeasonSheetsService(gateway, 'admin');
  const plan = await service.previewReset({ seasonNumber: 1, startedAt: null });
  let checks = 0;
  await assert.rejects(service.applyReset(plan, async () => { if (++checks === 2) throw new Error('access lost'); }), /access lost/);
  assert.deepEqual(gateway.writes, []);
});

test('a name row replaced after the review stops the reset without changing it', async () => {
  for (const change of [
    (names: Rows) => { names[1]![3] = 'Previous Name'; names.push(['1', 'new', 'new', 'Current Discord Name', 'Asgard', 'F', 'Player']); },
    (names: Rows) => { names.push(['3', 'p3', '', 'Current Discord Name', 'Asgard', '', 'Inactive']); },
  ]) {
    const gateway = new FakeGateway();
    const service = new SeasonSheetsService(gateway, 'admin');
    const plan = await service.previewReset({ seasonNumber: 1, startedAt: null });
    change(gateway.tabs.get('Player Name History')!);
    await assert.rejects(service.applyReset(plan, async () => {}), LeagueSheetDriftError);
    assert.deepEqual(gateway.writes, []);
  }
});
