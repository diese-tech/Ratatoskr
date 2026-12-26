import assert from 'node:assert/strict';
import test from 'node:test';
import type { Interaction } from 'discord.js';
import { openDatabase } from '../db/client.js';
import { getLeagueAuditState } from '../db/repositories/leagueAudits.js';
import { enqueueLeagueJob, getLeagueJob, transitionLeagueJob, type LeagueJobType } from '../db/repositories/leagueJobs.js';
import {
  createLeagueTransaction, createOrGetLeagueReconciliationTicket, getLeagueReconciliationTicket,
  getLeagueTransaction, saveLeagueTransactionPreview, transitionLeagueTransaction,
} from '../db/repositories/leagueOperations.js';
import { getLeagueSeasonState, markLeagueOffSeason } from '../db/repositories/leagueSeasons.js';
import { listLeagueFindings, replaceLeagueFindings } from '../db/repositories/leagueVerifiedState.js';
import { refreshLeagueOpsPanel, runLeagueAudit, type LeagueAuditCard, type LeagueAuditCardPort } from './leagueAudit.js';
import { hasLeagueStatusReceipt, leagueStatusCardColor } from './leagueAuditDiscord.js';
import type { LeagueJobWorker } from './leagueJobWorker.js';
import { cleanLeagueSnapshot } from './leagueOpsFixtures.test-support.js';
import { observeLeagueMember, scheduleDirtyLeagueCheck } from './leagueReconciliation.js';
import { closeLeagueForSeason, replyIfOffSeason } from './seasonPhase.js';

const now = new Date('2026-12-01T12:00:00Z');
const open = () => openDatabase(':memory:');
type Db = ReturnType<typeof open>;
const close = (db: Db, archive?: () => boolean) => closeLeagueForSeason({ db, operationScope: db, guildId: 'g',
  seasonNumber: 1, actorUserId: 'admin', publicSpreadsheetId: 'sheet', now, ...(archive ? { archive } : {}) });
const offSeason = (db: Db) => markLeagueOffSeason(db, { guildId: 'g', seasonNumber: 1,
  publicSpreadsheetId: 'sheet', actorUserId: 'admin', now });
const job = (db: Db, type: LeagueJobType, key: string) =>
  enqueueLeagueJob(db, { guildId: 'g', type, payload: { actorUserId: 'a', selections: key }, dedupeKey: key, now });

function seed(db: Db) {
  replaceLeagueFindings(db, 'g', 'member:one', ['Problem'], now);
  createOrGetLeagueReconciliationTicket(db, { reference: 'T1', guildId: 'g', actorUserId: 'a', fingerprint: 'f', summary: 's' });
  saveLeagueTransactionPreview(db, { guildId: 'g', actorUserId: 'a', intentKey: 'k', planFingerprint: 'p' });
  db.prepare("INSERT INTO league_reinstatement_reviews VALUES('tok','g','a','{}','2027-01-01',0,NULL)").run();
  createLeagueTransaction(db, { reference: 'DONE', guildId: 'g', kind: 'drop', actorUserId: 'a', payload: {} });
  db.prepare("UPDATE league_transactions SET status='completed' WHERE reference='DONE'").run();
  const stopped = job(db, 'transaction', 'stopped');
  transitionLeagueJob(db, stopped.reference, 'BLOCKED_REVIEW');
  return { stopped: stopped.reference, dirty: job(db, 'dirty', 'dirty').reference };
}
const count = (db: Db, table: string) => (db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;

test('close clears current checks and unused reviews but keeps history', async () => {
  const db = open();
  try {
    const refs = seed(db);
    assert.deepEqual(await close(db), { closed: true });
    assert.equal(getLeagueSeasonState(db, 'g')?.phase, 'off-season');
    assert.equal(listLeagueFindings(db, 'g').length, 0);
    assert.equal(count(db, 'league_transaction_previews'), 0);
    assert.equal(getLeagueReconciliationTicket(db, 'T1')?.status, 'resolved');
    assert.equal(count(db, 'league_jobs'), 2);
    assert.ok((db.prepare('SELECT dismissed_at FROM league_jobs WHERE reference=?').get(refs.stopped) as { dismissed_at: string }).dismissed_at);
    assert.equal(getLeagueJob(db, refs.dirty)?.status, 'COMPLETED');
    assert.equal((db.prepare('SELECT cancelled FROM league_reinstatement_reviews').get() as { cancelled: number }).cancelled, 1);
    assert.equal(getLeagueTransaction(db, 'DONE')?.status, 'completed');
  } finally { db.close(); }
});

test('each unfinished kind blocks the close with nothing changed', async () => {
  const transaction = (db: Db) => createLeagueTransaction(db, { reference: 'BLOCK', guildId: 'g', kind: 'drop', actorUserId: 'a', payload: {} });
  const cases: Array<(db: Db) => string> = [
    db => job(db, 'transaction', 'queued').reference,
    db => { const r = job(db, 'repair', 'r').reference; transitionLeagueJob(db, r, 'RECONCILIATION_REQUIRED'); return r; },
    db => { transaction(db); return 'BLOCK'; },
    db => { transaction(db); transitionLeagueTransaction(db, 'BLOCK', 'applying_discord', 'announcement_pending'); return 'BLOCK'; },
    db => { transaction(db); transitionLeagueTransaction(db, 'BLOCK', 'applying_discord', 'reconciliation_required'); return 'BLOCK'; },
    db => {
      db.pragma('foreign_keys = OFF');
      const columns = db.prepare('PRAGMA table_info(league_audit_repairs)').all() as Array<{ name: string; notnull: number; pk: number }>;
      const values: Record<string, string> = { reference: 'BLOCK', guild_id: 'g', status: 'applying' };
      const used = columns.filter(column => column.name in values || column.notnull || column.pk);
      db.pragma('ignore_check_constraints = ON');
      db.prepare(`INSERT INTO league_audit_repairs(${used.map(c => c.name)}) VALUES(${used.map(() => '?')})`)
        .run(...used.map(c => values[c.name] ?? '{}'));
      return 'BLOCK';
    },
  ];
  for (const arrange of cases) {
    const db = open();
    try {
      replaceLeagueFindings(db, 'g', 'member:one', ['Problem'], now);
      const reference = arrange(db);
      const result = await close(db);
      assert.equal(result.closed, false);
      assert.ok(!result.closed && result.blockers.length === 1 && result.blockers[0]!.includes(reference), JSON.stringify(result));
      assert.equal(getLeagueSeasonState(db, 'g'), undefined);
      assert.equal(listLeagueFindings(db, 'g').length, 1);
    } finally { db.close(); }
  }
});

test('a failed archive rolls the whole close back', async () => {
  const db = open();
  try {
    seed(db);
    const result = await close(db, () => { db.prepare('DELETE FROM league_transaction_previews').run(); return false; });
    assert.ok(!result.closed && /Nothing was changed/.test(result.blockers[0]!));
    assert.equal(getLeagueSeasonState(db, 'g'), undefined);
    assert.equal(count(db, 'league_transaction_previews'), 1);
    assert.equal(listLeagueFindings(db, 'g').length, 1);
  } finally { db.close(); }
});

function interaction(kind: 'command' | 'autocomplete' | 'component' | 'modal', name: string) {
  const replies: unknown[] = [];
  return { replies, value: {
    guildId: 'g', commandName: name, customId: name,
    isAutocomplete: () => kind === 'autocomplete', isChatInputCommand: () => kind === 'command',
    isMessageComponent: () => kind === 'component', isModalSubmit: () => kind === 'modal',
    reply: async (value: unknown) => { replies.push(value); }, respond: async (value: unknown) => { replies.push(value); },
  } as unknown as Interaction };
}

test('only league roster tools are answered, and only during the off-season', async () => {
  const db = open();
  try {
    const league = [['command', 'transaction'], ['autocomplete', 'transaction'], ['component', 'league-ops:open:x'],
      ['component', 'league-audit:page:x:0'], ['component', 'league-recovery:recheck:x'], ['component', 'reinstate:confirm:x'],
      ['modal', 'reinstate:x']] as const;
    for (const [kind, name] of league) assert.equal(await replyIfOffSeason(interaction(kind, name).value, db), false);
    offSeason(db);
    for (const [kind, name] of league) {
      const i = interaction(kind, name);
      assert.equal(await replyIfOffSeason(i.value, db), true, name);
      assert.equal(i.replies.length, 1);
    }
    for (const [kind, name] of [['command', 'season'], ['command', 'scout'], ['autocomplete', 'scout'],
      ['command', 'inhouse'], ['component', 'scout:create:x'], ['component', 'inhouse:join:x']] as const) {
      const i = interaction(kind, name);
      assert.equal(await replyIfOffSeason(i.value, db), false, name);
      assert.equal(i.replies.length, 0);
    }
  } finally { db.close(); }
});

test('off-season member updates and dirty checks queue nothing', () => {
  const db = open();
  const queued: string[] = [];
  const worker = { guildId: 'g', enqueue: (type: string) => { queued.push(type); } } as unknown as LeagueJobWorker;
  try {
    offSeason(db);
    replaceLeagueFindings(db, 'g', 'member:one', ['Problem'], now);
    assert.equal(observeLeagueMember(db, worker, null, 'one'), false);
    assert.equal(scheduleDirtyLeagueCheck(db, worker), false);
    assert.deepEqual(queued, []);
  } finally { db.close(); }
});

class Cards implements LeagueAuditCardPort {
  sent: LeagueAuditCard[] = [];
  edited: LeagueAuditCard[] = [];
  async findByReference() { return undefined; }
  async send(card: LeagueAuditCard) { this.sent.push(card); return 'm1'; }
  async delete() {}
  async edit(_id: string, card: LeagueAuditCard) { this.edited.push(card); }
}

test('an audit that finishes after the close stores nothing', async () => {
  const db = open();
  try {
    const clean = cleanLeagueSnapshot();
    const result = await runLeagueAudit({ db, operationScope: db, guildId: 'g', trigger: 'scheduled', now,
      freeAgentRoleId: clean.freeAgentRoleId, deferPresentation: true, cards: new Cards(),
      members: { getMembers: async () => [] },
      sheets: { load: async () => { offSeason(db); return { snapshot: clean, sources: {} as never }; } } });
    assert.deepEqual(result, { status: 'clean', issues: [] });
    assert.equal(listLeagueFindings(db, 'g').length, 0);
    assert.equal(count(db, 'league_daily_audits'), 0);
    assert.equal(count(db, 'league_verified_members'), 0);
    assert.equal(getLeagueAuditState(db, 'g'), undefined);
  } finally { db.close(); }
});

test('the off-season card ignores old problems and the heartbeat edits it in place', async () => {
  const db = open();
  const cards = new Cards();
  try {
    await refreshLeagueOpsPanel({ db, guildId: 'g', cards, now });
    offSeason(db);
    replaceLeagueFindings(db, 'g', 'member:one', ['Old problem'], now);
    await refreshLeagueOpsPanel({ db, guildId: 'g', cards, now, repost: true });
    assert.equal(cards.sent.length, 1);
    const card = cards.edited.at(-1)!;
    assert.equal(card.title, 'League Status · Off-season');
    assert.doesNotMatch(card.description, /problem/i);
    assert.deepEqual(card.actions, []);
    assert.equal(leagueStatusCardColor(card.description, card.title), 0x6B7280);
    assert.equal(getLeagueAuditState(db, 'g')?.lastRepostAt, now.toISOString());
    // With no buttons the port puts the reference at the end of the footer.
    assert.equal(hasLeagueStatusReceipt({ nonce: null, embeds: [{ footer: { text: `${card.footer} • REF` } }], components: [] } as never, 'REF'), true);
  } finally { db.close(); }
});

test('checked by hand clears only interrupted player changes, and keeps their record', async () => {
  const { closeLeagueForSeason } = await import('./seasonPhase.js');
  const { getLeagueTransaction } = await import('../db/repositories/leagueOperations.js');
  const db = open();
  try {
    createLeagueTransaction(db, { reference: 'CUT', guildId: 'g', kind: 'drop', actorUserId: 'a', payload: {} });
    transitionLeagueTransaction(db, 'CUT', 'applying_discord', 'reconciliation_required');
    createOrGetLeagueReconciliationTicket(db, { reference: 'CUT', guildId: 'g', actorUserId: 'a', fingerprint: 'f', summary: 's' });
    const attempt = (checkedByHand: boolean) => closeLeagueForSeason({ db, operationScope: {}, guildId: 'g', seasonNumber: 1,
      actorUserId: 'a', publicSpreadsheetId: 'sheet', now: new Date(), checkedByHand });
    const refused = await attempt(false);
    assert.ok(!refused.closed && refused.canConfirmByHand);
    createLeagueTransaction(db, { reference: 'LIVE', guildId: 'g', kind: 'drop', actorUserId: 'a', payload: {} });
    const live = await attempt(true);
    assert.ok(!live.closed && live.blockers.length === 1 && live.blockers[0]!.includes('LIVE') && !live.canConfirmByHand);
    transitionLeagueTransaction(db, 'LIVE', 'applying_discord', 'failed');
    assert.deepEqual(await attempt(true), { closed: true });
    assert.equal(getLeagueTransaction(db, 'CUT')?.status, 'reconciliation_required');
    const { listInterruptedLeagueTransactions, listLeagueMutationProblems } = await import('../db/repositories/leagueOperations.js');
    assert.equal(getLeagueReconciliationTicket(db, 'CUT')?.status, 'resolved');
    assert.deepEqual(listInterruptedLeagueTransactions(db), []); // no new alert after a restart
    assert.deepEqual(listLeagueMutationProblems(db, 'g'), []); // does not follow into the next season
    assert.deepEqual(db.prepare('SELECT reference,checked_by FROM league_transaction_checks').all(), [{ reference: 'CUT', checked_by: 'a' }]);
  } finally { db.close(); }
});
