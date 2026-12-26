import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDeparturePlan, buildDiscordRenamePlan, buildDropPlan, buildPickupPlan, buildRenamePlan, buildStaffRenamePlan, buildSelfDropPlan, buildTradePlan, buildOneWayTradePlan, LeagueMutationValidationError, type LeagueSnapshot } from '../domain/leagueOperations.js';
import { buildLeagueIntentPlan } from './leagueTransactionIntent.js';
import { openDatabase } from '../db/client.js';
import {
  createLeagueTransaction,
  createOrGetLeagueReconciliationTicket,
  getLeagueReconciliationTicket,
  getLeagueTransaction,
  hasSuccessfulLeagueAudit,
  recordLeagueAudit,
  resolveOpenLeagueReconciliationTickets,
  transitionLeagueTransaction,
} from '../db/repositories/leagueOperations.js';
import { LeagueSheetDriftError, LeagueSheetInputError, LeagueSheetReconciliationRequiredError, type DraftPickMove } from './leagueSheets.js';
import { createLeagueAuditRepair, getLeagueAuditRepair } from '../db/repositories/leagueAuditRepairs.js';
import {
  buildLeagueAnnouncement,
  executeLeagueTransaction,
  leagueTransactionPlanFingerprint,
  LeagueReconciliationTicketError,
  LeagueTransactionPreviewChangedError,
  reconcilePendingLeagueTransactions,
  type LeagueRoleState,
} from './leagueTransactions.js';

function snapshot(): LeagueSnapshot {
  return {
    teams: [
      { teamKey: 'Vanaheim|A', franchise: 'A', division: 'Vanaheim', teamRoleId: 'team-a', teamRole: 'A VD', divisionRoleId: 'division', active: true },
      { teamKey: 'Vanaheim|B', franchise: 'B', division: 'Vanaheim', teamRoleId: 'team-b', teamRole: 'B VD', divisionRoleId: 'division', active: true },
    ],
    rosters: [
      { sheetRow: 6, division: 'Vanaheim', franchise: 'A', teamRoleId: 'team-a', team: 'A VD', discordId: 'one', player: 'One', rosterStatus: 'Captain' },
      { sheetRow: 7, division: 'Vanaheim', franchise: 'B', teamRoleId: 'team-b', team: 'B VD', discordId: 'two', player: 'Two', rosterStatus: 'Player' },
    ],
    names: [
      { sheetRow: 6, discordId: 'one', currentLeagueName: 'One', knownName: 'One', nameStatus: 'Current Discord Name', division: 'Vanaheim', franchise: 'A', leagueStatus: 'Captain' },
      { sheetRow: 7, discordId: 'two', currentLeagueName: 'Two', knownName: 'Two', nameStatus: 'Current Discord Name', division: 'Vanaheim', franchise: 'B', leagueStatus: 'Player' },
      { sheetRow: 8, discordId: 'free', currentLeagueName: 'Free', knownName: 'Free', nameStatus: 'Current Discord Name', division: 'Vanaheim', franchise: '', leagueStatus: 'Free Agent' },
    ],
    discordMembers: [
      { discordId: 'one', displayName: 'One', roleIds: ['team-a', 'division'] },
      { discordId: 'two', displayName: 'Two', roleIds: ['team-b', 'division'] },
      { discordId: 'free', displayName: 'Free', roleIds: ['free-agent', 'division'] },
    ],
    publicRosters: { Vanaheim: { teams: { A: ['One'], B: ['Two'] }, freeAgents: ['Free'] } },
    freeAgentRoleId: 'free-agent',
  };
}

function fixture(sheetFailure?: Error, prepareFailure?: Error) {
  const db = openDatabase(':memory:');
  const events: string[] = [];
  const announcementReferences: string[] = [];
  const current = snapshot();
  const sheets = {
    load: async () => ({ snapshot: current, sources: {} as never }),
    assertUnchanged: async () => { events.push('sheet-preflight'); },
    prepare: () => {
      events.push('sheet-targets');
      if (prepareFailure) throw prepareFailure;
      return { publicUpdates: [] };
    },
    apply: async () => { events.push('sheet-apply'); if (sheetFailure) throw sheetFailure; },
    appendTransactionHistory: async (): Promise<DraftPickMove[]> => { events.push('history'); return []; },
  };
  const discord = {
    validateMemberAbsent: async (discordId: string, _presentRemedy?: 'drop' | 'self-drop') => { events.push(`discord-absence:${discordId}`); },
    validateRoleState: async (discordId: string) => { events.push(`discord-preflight:${discordId}`); },
    validateDisplayName: async (discordId: string, expected: string) => { events.push(`discord-name-preflight:${discordId}:${expected}`); },
    applyRoleChange: async (change: { discordId: string }) => { events.push(`discord:${change.discordId}`); },
    rollbackRoleChange: async (change: { discordId: string }) => { events.push(`rollback:${change.discordId}`); },
    findAnnouncement: async () => undefined,
    announce: async (_announcement: unknown, reference: string) => {
      announcementReferences.push(reference);
      events.push('announce');
      return 'message';
    },
  };
  return { db, events, announcementReferences, current, sheets, discord };
}

test('staff rename stores the nickname before writing Discord and then syncs sheets and history', async () => {
  const f = fixture();
  try {
    const member = f.current.discordMembers[0]!;
    member.nickname = null;
    const plan = buildStaffRenamePlan(f.current, 'one', 'One Prime');
    const reference = 'YSL-TRX-NICKNAME';
    const discord = { ...f.discord,
      validateNicknameChange: async () => { f.events.push('nickname-preflight'); },
      applyNicknameChange: async () => {
        const record = getLeagueTransaction(f.db, reference)!;
        assert.equal(record.status, 'applying_discord');
        assert.deepEqual((record.payload as { plan: typeof plan }).plan.discordNicknameChange, plan.discordNicknameChange);
        member.nickname = 'One Prime'; member.displayName = 'One Prime'; f.events.push('nickname-write');
      },
      verifyNicknameChange: async () => { assert.equal(member.nickname, 'One Prime'); f.events.push('nickname-verified'); },
      rollbackNicknameChange: async () => assert.fail('Successful rename must not roll back'),
    };
    const result = await executeLeagueTransaction({ db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'valk', actorName: 'Valkyrie',
      freeAgentRoleId: 'free-agent', now: new Date(), sheets: f.sheets, discord, buildPlan: () => plan,
      expectedPlanFingerprint: leagueTransactionPlanFingerprint(plan), jobReference: reference });
    assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed');
    assert.equal(member.nickname, 'One Prime');
    assert.ok(f.events.indexOf('nickname-write') < f.events.indexOf('sheet-apply'));
    assert.ok(f.events.indexOf('sheet-apply') < f.events.indexOf('nickname-verified'));
    assert.ok(f.events.indexOf('nickname-verified') < f.events.indexOf('history'));
  } finally { f.db.close(); }
});

test('nickname transactions restore proven unwritten sheets but quarantine ambiguous writes and interrupted recovery', async () => {
  for (const failure of ['sheet-drift', 'sheet-response', 'nickname-response', 'verification'] as const) {
    const f = fixture(failure === 'sheet-drift' ? new LeagueSheetDriftError('Changed before write')
      : failure === 'sheet-response' ? new LeagueSheetReconciliationRequiredError('Sheets response lost') : undefined);
    try {
      const member = f.current.discordMembers[0]!; member.nickname = null;
      const plan = buildStaffRenamePlan(f.current, 'one', 'One Prime');
      const reference = `YSL-TRX-NICK-${failure}`;
      let rollbackCount = 0;
      const discord = { ...f.discord, validateNicknameChange: async () => {},
        applyNicknameChange: async () => {
          member.nickname = 'One Prime'; member.displayName = 'One Prime';
          if (failure === 'nickname-response') throw Object.assign(Error('Nickname response lost'), { reconciliationRequired: true });
        },
        verifyNicknameChange: async () => { if (failure === 'verification') throw Error('Changed again after sheets'); },
        rollbackNicknameChange: async () => { rollbackCount++; member.nickname = null; member.displayName = 'One'; },
      };
      await assert.rejects(() => executeLeagueTransaction({ db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'valk', actorName: 'Valkyrie',
        freeAgentRoleId: 'free-agent', now: new Date(), sheets: f.sheets, discord, buildPlan: () => plan, jobReference: reference }));
      assert.equal(getLeagueTransaction(f.db, reference)?.status, failure === 'sheet-drift' ? 'failed' : 'reconciliation_required');
      assert.equal(rollbackCount, failure === 'sheet-drift' ? 1 : 0);
      assert.equal(member.nickname, failure === 'sheet-drift' ? null : 'One Prime');
      assert.ok(!f.events.includes('history'));
      if (failure !== 'sheet-drift') {
        await reconcilePendingLeagueTransactions({ db: f.db, sheets: f.sheets,
          discord: { ...discord, applyNicknameChange: async () => assert.fail('Recovery must not replay a nickname') } });
        assert.equal(getLeagueTransaction(f.db, reference)?.status, 'reconciliation_required');
        assert.equal(rollbackCount, 0);
      }
    } finally { f.db.close(); }
  }
});

test('a queued rename blocks a changed nickname before creating a mutation record', async () => {
  const f = fixture();
  try {
    const member = f.current.discordMembers[0]!; member.nickname = null;
    const fingerprint = leagueTransactionPlanFingerprint(buildStaffRenamePlan(f.current, 'one', 'One Prime'));
    member.nickname = 'New staff edit'; member.displayName = 'New staff edit';
    await assert.rejects(() => executeLeagueTransaction({ db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'valk', actorName: 'Valkyrie',
      freeAgentRoleId: 'free-agent', now: new Date(), sheets: f.sheets, discord: f.discord,
      buildPlan: current => buildStaffRenamePlan(current, 'one', 'One Prime'), expectedPlanFingerprint: fingerprint,
      jobReference: 'YSL-TRX-STALE-NICK' }), LeagueTransactionPreviewChangedError);
    assert.equal(getLeagueTransaction(f.db, 'YSL-TRX-STALE-NICK'), undefined);
    assert.equal(member.nickname, 'New staff edit');
    assert.ok(!f.events.includes('sheet-apply'));
  } finally { f.db.close(); }
});

test('every confirmed mutation audits before Discord and completes the durable sequence', async () => {
  const f = fixture();
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
    expectedPlanFingerprint: leagueTransactionPlanFingerprint(buildTradePlan(f.current, 'one', 'two')),
  });
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), true);
  assert.deepEqual(f.events, [
    'sheet-preflight', 'sheet-targets', 'discord-preflight:one', 'discord-preflight:two',
    'discord:one', 'discord:two', 'sheet-apply', 'announce', 'history',
  ]);
  assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed');
  assert.equal(getLeagueTransaction(f.db, result.reference)?.announcementId, 'message');
  f.db.close();
});

test('moving a top-4 draft pick sends one best-effort staff note after history', async () => {
  const f = fixture();
  const notes: string[] = [];
  f.sheets.appendTransactionHistory = async () => {
    f.events.push('history');
    return [{ discordId: 'two', player: 'Two', division: 'Vanaheim', team: 'B', round: '2', pick: '16', sheetRow: 6 }];
  };
  const discord = { ...f.discord, notifyStaff: async (content: string) => { notes.push(content); throw new Error('staff-ops down'); } };
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0], `Top-4 draft pick moved (trade · ${result.reference}):\n**Two** (Vanaheim B R2 (#16))`);
  assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed');
  f.db.close();
});

test('rename can repair only its targeted Discord-name drift without bypassing the remaining audit', async () => {
  const f = fixture();
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';

  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  });

  assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed');
  assert.ok(f.events.includes('sheet-apply'));
  f.db.close();
});

test('rename stops before writing if the Discord display name changes after the initial snapshot', async () => {
  const f = fixture();
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';
  const ticket = createOrGetLeagueReconciliationTicket(f.db, {
    reference: 'YSL-REC-RENAME', guildId: 'guild', actorUserId: 'admin', fingerprint: 'rename-drift', summary: 'Name drift',
  });
  f.discord.validateDisplayName = async () => {
    throw new LeagueMutationValidationError('That player’s Discord display name changed after the transaction was loaded. Review the newest value; no changes were made.');
  };

  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  }), /display name changed.*no changes were made/i);

  assert.equal(f.events.includes('sheet-apply'), false);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  assert.equal(getLeagueReconciliationTicket(f.db, ticket.reference)?.status, 'open');
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false);
  f.db.close();
});

test('rename keeps audit and reconciliation state open when the sheet write fails', async () => {
  const f = fixture(new LeagueSheetDriftError('The roster changed before the rename could be written.'));
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';
  const ticket = createOrGetLeagueReconciliationTicket(f.db, {
    reference: 'YSL-REC-RENAME-WRITE', guildId: 'guild', actorUserId: 'admin', fingerprint: 'rename-write-drift', summary: 'Name drift',
  });

  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  }), /roster changed/i);

  assert.equal(getLeagueReconciliationTicket(f.db, ticket.reference)?.status, 'open');
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false);
  f.db.close();
});

test('rename exemption does not bypass unrelated league drift', async () => {
  const f = fixture();
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';
  f.current.discordMembers.find((member) => member.discordId === 'two')!.roleIds.push('team-a');

  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  }), /’s team doesn’t match\nDiscord says: .* and /);

  assert.equal(f.events.includes('sheet-apply'), false);
  f.db.close();
});

test('rename exemption does not overwrite a different manual Current Rosters name', async () => {
  const f = fixture();
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';
  f.current.rosters.find((row) => row.discordId === 'one')!.player = 'Manual Third Name';

  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  }), /Manual Third Name’s name doesn’t match Discord\nDiscord says: “[^”]*”\nOur roster says: “Manual Third Name”\nOur name list says: “One”/);

  assert.equal(f.events.includes('sheet-apply'), false);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('confirmation rejects a plan that differs from the administrator preview', async () => {
  const f = fixture();
  const previewed = buildTradePlan(f.current, 'one', 'two');
  const expectedPlanFingerprint = leagueTransactionPlanFingerprint(previewed);
  f.current.rosters.find((row) => row.discordId === 'one')!.rosterStatus = 'Player';
  f.current.names.find((row) => row.discordId === 'one')!.leagueStatus = 'Player';
  await assert.rejects(
    () => executeLeagueTransaction({
      db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
      freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
      buildPlan: (current) => buildTradePlan(current, 'one', 'two'), expectedPlanFingerprint,
    }),
    (error: unknown) => error instanceof LeagueTransactionPreviewChangedError
      && error.plan.rosters.find((row) => row.discordId === 'one')?.rosterStatus === 'Player',
  );
  assert.deepEqual(f.events, []);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('replacement selection changes the durable preview fingerprint', () => {
  assert.notEqual(
    leagueTransactionPlanFingerprint(buildDropPlan(snapshot(), 'one')),
    leagueTransactionPlanFingerprint(buildDropPlan(snapshot(), 'one', 'free')),
  );
});

test('trade announcement uses the locked Yggdrasil copy, pings only both team roles, and resolves player names', () => {
  const plan = buildTradePlan(snapshot(), 'one', 'two');
  assert.deepEqual(buildLeagueAnnouncement(plan, 'Admin'), {
    content: '<@&team-a> <@&team-b> <@one> <@two>',
    allowedRoleIds: ['team-a', 'team-b'],
    title: 'Word Travels the Branches',
    description: [
      'Ratatoskr carries news of an agreement between <@&team-a> and <@&team-b>.',
      '',
      '**One** (<@one>) leaves <@&team-a> to join <@&team-b>.',
      '**Two** (<@two>) leaves <@&team-b> to join <@&team-a>.',
    ].join('\n'),
    footer: 'Posted by Admin',
  });
});

test('departure announcement uses the locked copy, stored league name, and only the team ping', () => {
  const current = snapshot();
  current.discordMembers = current.discordMembers.filter((member) => member.discordId !== 'one');
  const plan = buildDeparturePlan(current, 'one');
  assert.deepEqual(buildLeagueAnnouncement(plan, 'Admin'), {
    content: '<@&team-a>',
    allowedRoleIds: ['team-a'],
    title: 'Word Travels the Branches',
    description: 'Ratatoskr carries word from <@&team-a>.\n\n**One** leaves <@&team-a> and the YSL server.',
    footer: 'Posted by Admin',
  });
});

test('combined exit announcements use one team notice and the locked transaction language', () => {
  const drop = buildDropPlan(snapshot(), 'one', 'free');
  assert.equal(buildLeagueAnnouncement(drop, 'Admin')?.content, '<@&team-a> <@one> <@free>');
  assert.deepEqual(buildLeagueAnnouncement(drop, 'Admin')?.allowedRoleIds, ['team-a']);
  assert.equal(buildLeagueAnnouncement(drop, 'Admin')?.description,
    'Ratatoskr carries word from <@&team-a>.\n\n<@&team-a> drops **One** (<@one>) into free agency and picks up **Free** (<@free>).');

  const selfDrop = buildSelfDropPlan(snapshot(), 'one', 'free');
  assert.equal(buildLeagueAnnouncement(selfDrop, 'Admin')?.description,
    'Ratatoskr carries word from <@&team-a>.\n\n**One** (<@one>) self-drops from <@&team-a>. <@&team-a> picks up **Free** (<@free>) in their place.');

  const departed = snapshot();
  departed.discordMembers = departed.discordMembers.filter((member) => member.discordId !== 'one');
  const departure = buildDeparturePlan(departed, 'one', 'free');
  assert.equal(buildLeagueAnnouncement(departure, 'Admin')?.description,
    'Ratatoskr carries word from <@&team-a>.\n\n**One** leaves <@&team-a> and the YSL server. <@&team-a> picks up **Free** (<@free>) in their place.');
});

test('absent self-drop announcement uses the stored league name instead of a dead Discord mention', () => {
  const current = snapshot();
  current.discordMembers = current.discordMembers.filter((member) => member.discordId !== 'one');
  const selfDrop = buildSelfDropPlan(current, 'one');
  assert.equal(buildLeagueAnnouncement(selfDrop, 'Admin')?.description,
    'Ratatoskr carries word from <@&team-a>.\n\n**One** self-drops from <@&team-a>.');
});

test('departure resolves only its selected absent roster member and skips Discord role mutation', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDeparturePlan(current, 'one'),
    expectedPlanFingerprint: leagueTransactionPlanFingerprint(buildDeparturePlan(f.current, 'one')),
  });
  assert.deepEqual(f.events, [
    'sheet-preflight', 'sheet-targets', 'discord-absence:one', 'sheet-apply', 'announce', 'history',
  ]);
  assert.equal(getLeagueTransaction(f.db, result.reference)?.kind, 'departure');
  assert.equal(f.events.some((event) => event.startsWith('discord-preflight:')), false);
  assert.equal(f.events.some((event) => event.startsWith('discord:one')), false);
  f.db.close();
});

test('departure with replacement validates and mutates only the present replacement', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDeparturePlan(current, 'one', 'free'),
  });
  assert.deepEqual(f.events, [
    'sheet-preflight', 'sheet-targets', 'discord-preflight:free', 'discord-absence:one',
    'discord:free', 'sheet-apply', 'announce', 'history',
  ]);
  f.db.close();
});

test('self-drop with replacement performs both live Discord role changes under one transaction', async () => {
  const f = fixture();
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildSelfDropPlan(current, 'one', 'free'),
  });
  assert.equal(getLeagueTransaction(f.db, result.reference)?.kind, 'self-drop');
  assert.deepEqual(f.events, [
    'sheet-preflight', 'sheet-targets', 'discord-preflight:one', 'discord-preflight:free',
    'discord:one', 'discord:free', 'sheet-apply', 'announce', 'history',
  ]);
  f.db.close();
});

test('self-drop processes a rostered player who already left Discord without role mutation', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildSelfDropPlan(current, 'one'),
  });
  assert.equal(getLeagueTransaction(f.db, result.reference)?.kind, 'self-drop');
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), true);
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets', 'discord-absence:one', 'sheet-apply', 'announce', 'history']);
  f.db.close();
});

test('absent self-drop with replacement validates absence and mutates only the replacement', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildSelfDropPlan(current, 'one', 'free'),
  });
  assert.deepEqual(f.events, [
    'sheet-preflight', 'sheet-targets', 'discord-preflight:free', 'discord-absence:one',
    'discord:free', 'sheet-apply', 'announce', 'history',
  ]);
  f.db.close();
});

test('absent self-drop fails closed if the player returned after the roster snapshot loaded', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  const ticket = createOrGetLeagueReconciliationTicket(f.db, {
    reference: 'YSL-REC-SELF-DROP', guildId: 'guild', actorUserId: 'admin', fingerprint: 'self-drop-absence', summary: 'Absent roster player',
  });
  let presentRemedy: 'drop' | 'self-drop' | undefined;
  f.discord.validateMemberAbsent = async (_discordId, remedy) => {
    presentRemedy = remedy;
    f.events.push('discord-absence:one');
    throw new LeagueMutationValidationError('That player is back in the YSL server. Run `/transaction self-drop` again.');
  };
  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildSelfDropPlan(current, 'one'),
  }), /back in the YSL server.*transaction self-drop/i);
  assert.equal(presentRemedy, 'self-drop');
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets', 'discord-absence:one']);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  assert.equal(getLeagueReconciliationTicket(f.db, ticket.reference)?.status, 'open');
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false);
  f.db.close();
});

test('departure fails closed when fresh Discord absence cannot be confirmed', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  f.discord.validateMemberAbsent = async () => {
    f.events.push('discord-absence:one');
    throw new LeagueMutationValidationError('That player is back in the YSL server.');
  };
  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDeparturePlan(current, 'one'),
  }), /back in the YSL server/i);
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets', 'discord-absence:one']);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('departure is not blocked by other players who also left, but does not report a clean roster', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one' && member.discordId !== 'two');
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDeparturePlan(current, 'one'),
  });
  assert.equal(getLeagueTransaction(f.db, result.reference)?.kind, 'departure');
  assert.equal(f.events.includes('sheet-apply'), true);
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false, 'two is still absent');
  f.db.close();
});

test('another player\'s Discord name mismatch does not block a move, but the roster is not reported clean', async () => {
  for (const kind of ['trade', 'departure'] as const) {
    const f = fixture();
    f.current.discordMembers.find((member) => member.discordId === 'free')!.displayName = 'HolidayName';
    if (kind === 'departure') f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
    const ticket = createOrGetLeagueReconciliationTicket(f.db, { reference: 'YSL-TKT-NAME', guildId: 'guild', actorUserId: 'admin', fingerprint: 'name', summary: 'name' });
    const result = await executeLeagueTransaction({
      db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
      freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
      buildPlan: (current) => kind === 'trade' ? buildTradePlan(current, 'one', 'two') : buildDeparturePlan(current, 'one'),
    });
    assert.equal(getLeagueTransaction(f.db, result.reference)?.kind, kind);
    assert.equal(f.events.includes('sheet-apply'), true);
    assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false, 'the name still needs review');
    assert.equal(getLeagueReconciliationTicket(f.db, ticket.reference)?.status, 'open');
    f.db.close();
  }
});

test('a name mismatch still blocks when it is on a moved player or between our own records', async () => {
  for (const drift of [
    (current: LeagueSnapshot) => { current.discordMembers.find((member) => member.discordId === 'two')!.displayName = 'HolidayName'; },
    (current: LeagueSnapshot) => { current.rosters.push({ ...current.rosters[1]!, sheetRow: 8, discordId: 'three', player: 'Wrong' });
      current.names.push({ ...current.names[1]!, sheetRow: 9, discordId: 'three', currentLeagueName: 'Three', knownName: 'Three' });
      current.discordMembers.push({ discordId: 'three', displayName: 'Three', roleIds: ['team-b', 'division'] });
      current.publicRosters.Vanaheim!.teams.B = ['Two', 'Three']; },
  ]) {
    const f = fixture();
    drift(f.current);
    await assert.rejects(executeLeagueTransaction({
      db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
      freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
      buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
    }), /made no changes.*league audit failed/i);
    assert.deepEqual(f.events, []);
    f.db.close();
  }
});

test('departure still blocks a roster problem that is not another departure', async () => {
  const f = fixture();
  f.current.discordMembers = f.current.discordMembers.filter((member) => member.discordId !== 'one');
  f.current.publicRosters.Vanaheim!.teams.B = ['Wrong'];
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDeparturePlan(current, 'one'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  assert.ok(reference);
  assert.equal(getLeagueReconciliationTicket(f.db, reference)?.status, 'open');
  assert.deepEqual(f.events, []);
  f.db.close();
});

test('failed daily audit blocks every mutation and records no transaction', async () => {
  const f = fixture();
  f.current.publicRosters.Vanaheim!.teams.A = ['Wrong'];
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => {
    assert.match(error.message, /made no changes.*league audit failed/i);
    return error.reference!;
  });
  assert.equal(hasSuccessfulLeagueAudit(f.db, 'guild', '2026-09-30'), false);
  assert.equal(getLeagueReconciliationTicket(f.db, reference)?.status, 'open');
  assert.deepEqual(f.events, []);
  f.db.close();
});

test('a transaction sheet-load ticket preserves safe actionable input details', async () => {
  const f = fixture();
  f.sheets.load = async () => { throw new LeagueSheetInputError({
    code: 'LEAGUE_SHEET_MISSING_DISCORD_ID',
    summary: 'Player Name History row 234 has player information, but its Discord ID cell in column A is blank.',
    next: 'Open Player Name History row 234, repair column A, then retry the action.',
  }); };
  try {
    await assert.rejects(() => executeLeagueTransaction({
      db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
      freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
      buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
    }), (error: unknown) => error instanceof LeagueReconciliationTicketError
      && error.operationalCode === 'LEAGUE_SHEET_MISSING_DISCORD_ID'
      && /row 234/.test(error.operationalSummary ?? '')
      && /retry the action/.test(error.operationalNext ?? '')
      && error.operationalNoChanges === true);
    assert.deepEqual(f.events, []);
  } finally {
    f.db.close();
  }
});

test('the same unresolved sheet drift reuses one durable ticket and a clean audit resolves it', async () => {
  const f = fixture();
  f.current.publicRosters.Vanaheim!.teams.A = ['Wrong'];
  const attempt = () => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildRenamePlan(current, 'one', 'Renamed'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  const firstReference = await attempt();
  const secondReference = await attempt();
  assert.equal(secondReference, firstReference);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_reconciliation_tickets').get() as { count: number }).count, 1);

  f.current.publicRosters.Vanaheim!.teams.A = ['One'];
  await attempt();
  assert.equal(getLeagueReconciliationTicket(f.db, firstReference)?.status, 'resolved');
  f.db.close();
});

test('an unresolved public roster target blocks all Discord and durable mutation work', async () => {
  const f = fixture(undefined, new Error('No empty slot was found in the managed team block.'));
  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }), /No empty slot/i);
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets']);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('targeted role preflight validates complete role integrity even for a rename', async () => {
  const f = fixture();
  recordLeagueAudit(f.db, { guildId: 'guild', auditDate: '2026-09-30', status: 'passed', issues: [] });
  f.current.discordMembers.find((member) => member.discordId === 'one')!.roleIds.push('team-b');
  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildRenamePlan(current, 'one', 'Renamed'),
  }), /’s team doesn’t match\nDiscord says: .* and /);
  assert.deepEqual(f.events, []);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('rename force-validates fresh role state even though it does not mutate roles', async () => {
  const f = fixture();
  f.current.discordMembers.find((member) => member.discordId === 'one')!.displayName = 'One Prime';
  f.discord.validateRoleState = async (discordId: string) => {
    f.events.push(`discord-preflight:${discordId}`);
    throw new Error(`Complete league role state changed for ${discordId}.`);
  };

  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildDiscordRenamePlan(current, 'one', 'One Prime'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);

  assert.ok(reference);
  assert.equal(getLeagueReconciliationTicket(f.db, reference)?.status, 'open');
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets', 'discord-preflight:one']);
  f.db.close();
});

test('fresh role drift opens a durable no-write reconciliation ticket', async () => {
  const f = fixture();
  f.discord.validateRoleState = async (discordId: string) => {
    f.events.push(`discord-preflight:${discordId}`);
    throw new Error(`Complete league role state changed for ${discordId}.`);
  };
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  assert.ok(reference);
  assert.equal(getLeagueReconciliationTicket(f.db, reference)?.status, 'open');
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  assert.deepEqual(f.events, ['sheet-preflight', 'sheet-targets', 'discord-preflight:one']);
  f.db.close();
});

test('role drift detected between participant mutations leaves a durable reconciliation transaction', async () => {
  const f = fixture();
  f.discord.applyRoleChange = async (change: { discordId: string }) => {
    f.events.push(`discord:${change.discordId}`);
    if (change.discordId === 'two') {
      throw Object.assign(new Error('Discord roles changed before Ratatoskr updated two.'), { reconciliationRequired: true });
    }
  };
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  assert.equal(getLeagueTransaction(f.db, reference)?.status, 'reconciliation_required');
  assert.equal(f.events.some((event) => event.startsWith('rollback:')), false);
  assert.equal(f.events.includes('sheet-apply'), false);
  f.db.close();
});

test('targeted preflight rejects stale current-name assignment metadata after the daily audit', async () => {
  const f = fixture();
  recordLeagueAudit(f.db, { guildId: 'guild', auditDate: '2026-09-30', status: 'passed', issues: [] });
  f.current.names.find((row) => row.discordId === 'one')!.franchise = 'B';
  await assert.rejects(() => executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildRenamePlan(current, 'one', 'Renamed'),
  }), /’s league records disagree\nOur name list says: .*\nOur roster says: /);
  assert.deepEqual(f.events, []);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS count FROM league_transactions').get() as { count: number }).count, 0);
  f.db.close();
});

test('a safe sheet preflight failure rolls Discord back and closes the attempt as failed', async () => {
  const f = fixture(new LeagueSheetDriftError('changed'));
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => { assert.match(error.message, /changed/); return error.reference!; });
  assert.deepEqual(f.events.slice(-2), ['rollback:two', 'rollback:one']);
  assert.equal(getLeagueTransaction(f.db, reference)?.status, 'failed');
  f.db.close();
});

test('an ambiguous sheet write never rolls Discord back and requires reconciliation', async () => {
  const f = fixture(new LeagueSheetReconciliationRequiredError('partial'));
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  assert.equal(f.events.some((event) => event.startsWith('rollback:')), false);
  assert.equal(getLeagueTransaction(f.db, reference)?.status, 'reconciliation_required');
  f.db.close();
});

test('startup recovery reuses a confirmed announcement and appends history idempotently', async () => {
  const f = fixture();
  f.discord.announce = async (_announcement, reference) => {
    f.announcementReferences.push(reference);
    f.events.push('announce');
    throw new Error('temporary');
  };
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildTradePlan(current, 'one', 'two'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  assert.equal(getLeagueTransaction(f.db, reference)?.status, 'announcement_pending');
  f.discord.announce = async (_announcement, recoveryReference) => {
    f.announcementReferences.push(recoveryReference);
    f.events.push('recovered-announce');
    return 'recovered-message';
  };
  await reconcilePendingLeagueTransactions({ db: f.db, sheets: f.sheets, discord: f.discord });
  assert.equal(getLeagueTransaction(f.db, reference)?.status, 'completed');
  assert.equal(getLeagueTransaction(f.db, reference)?.announcementId, 'recovered-message');
  assert.deepEqual(f.events.slice(-2), ['recovered-announce', 'history']);
  assert.deepEqual(f.announcementReferences, [reference, reference]);
  await reconcilePendingLeagueTransactions({ db: f.db, sheets: f.sheets, discord: f.discord });
  assert.equal(f.events.filter((event) => event === 'recovered-announce').length, 1);
  f.db.close();
});

test('startup recovery quarantines and reports transactions interrupted during mutation', async () => {
  const f = fixture();
  const payload = { plan: buildTradePlan(f.current, 'one', 'two'), record: { reference: '', effectiveDate: '2026-09-30', processedById: 'admin', processedBy: 'Admin' } };
  createLeagueTransaction(f.db, { reference: 'YSL-TRX-DISCORD', guildId: 'guild', kind: 'trade', actorUserId: 'admin', payload });
  createLeagueTransaction(f.db, { reference: 'YSL-TRX-SHEETS', guildId: 'guild', kind: 'trade', actorUserId: 'admin', payload });
  transitionLeagueTransaction(f.db, 'YSL-TRX-SHEETS', 'applying_discord', 'applying_sheets');
  const reports: { reference: string; message: string }[] = [];
  await reconcilePendingLeagueTransactions({
    db: f.db,
    sheets: f.sheets,
    discord: f.discord,
    reportError: async (reference, error) => {
      reports.push({ reference, message: error instanceof Error ? error.message : String(error) });
      return { staffDelivered: true };
    },
  });
  assert.equal(getLeagueTransaction(f.db, 'YSL-TRX-DISCORD')?.status, 'reconciliation_required');
  assert.equal(getLeagueTransaction(f.db, 'YSL-TRX-SHEETS')?.status, 'reconciliation_required');
  assert.deepEqual(reports.map((report) => report.reference), ['YSL-TRX-DISCORD', 'YSL-TRX-SHEETS']);
  assert.equal(reports.every((report) => /manual reconciliation is required/i.test(report.message)), true);
  await reconcilePendingLeagueTransactions({
    db: f.db, sheets: f.sheets, discord: f.discord,
    reportError: async () => { throw new Error('delivered alerts must not retry'); },
  });
  assert.deepEqual(f.events, []);
  f.db.close();
});

test('startup recovery retries an undelivered reconciliation alert on the next run', async () => {
  const f = fixture();
  const payload = { plan: buildTradePlan(f.current, 'one', 'two'), record: { reference: '', effectiveDate: '2026-09-30', processedById: 'admin', processedBy: 'Admin' } };
  createLeagueTransaction(f.db, { reference: 'YSL-TRX-RETRY', guildId: 'guild', kind: 'trade', actorUserId: 'admin', payload });
  let attempts = 0;
  const recover = () => reconcilePendingLeagueTransactions({
    db: f.db, sheets: f.sheets, discord: f.discord,
    reportError: async () => ({ staffDelivered: ++attempts > 1 }),
  });
  await recover();
  assert.equal(getLeagueTransaction(f.db, 'YSL-TRX-RETRY')?.reconciliationAlertedAt, null);
  await recover();
  assert.ok(getLeagueTransaction(f.db, 'YSL-TRX-RETRY')?.reconciliationAlertedAt);
  assert.equal(attempts, 2);
  await recover();
  assert.equal(attempts, 2);
  f.db.close();
});

test('startup recovery delivers an undelivered sheet reconciliation ticket once', async () => {
  const f = fixture();
  f.current.publicRosters.Vanaheim!.teams.A = ['Wrong'];
  const reference = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-09-30T17:00:00-04:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: (current) => buildRenamePlan(current, 'one', 'Renamed'),
  }).then(() => '', (error: Error & { reference?: string }) => error.reference!);
  let attempts = 0;
  const recover = () => reconcilePendingLeagueTransactions({
    db: f.db, sheets: f.sheets, discord: f.discord,
    reportError: async (reportedReference, error) => {
      assert.equal(reportedReference, reference);
      assert.match(error instanceof Error ? error.message : String(error), /made no changes/i);
      return { staffDelivered: ++attempts > 1 };
    },
  });
  await recover();
  assert.equal(getLeagueReconciliationTicket(f.db, reference)?.alertedAt, null);
  await recover();
  assert.ok(getLeagueReconciliationTicket(f.db, reference)?.alertedAt);
  await recover();
  assert.equal(attempts, 2);
  f.db.close();
});

test('startup recovery turns an interrupted audit repair into one durable staff reconciliation alert', async () => {
  const f = fixture();
  createLeagueAuditRepair(f.db, {
    reference: 'YSL-AUD-FIX-CRASH', guildId: 'guild', auditReference: 'YSL-AUD-1234', actorUserId: 'admin',
    finding: 'A player role may not match the managed sheets.', action: 'repair-roles',
  });
  const reports: string[] = [];
  const recover = () => reconcilePendingLeagueTransactions({
    db: f.db, sheets: f.sheets, discord: f.discord,
    reportError: async (reference, error) => {
      assert.equal(reference, 'YSL-AUD-FIX-CRASH');
      // A possibly partial repair must never be reported as a no-change stop.
      assert.equal(error instanceof LeagueReconciliationTicketError, false);
      assert.doesNotMatch(error instanceof Error ? error.message : String(error), /made no changes/i);
      reports.push(error instanceof Error ? error.message : String(error));
      return { staffDelivered: true };
    },
  });

  await recover();
  assert.equal(getLeagueAuditRepair(f.db, 'YSL-AUD-FIX-CRASH')?.status, 'reconciliation_required');
  assert.ok(getLeagueReconciliationTicket(f.db, 'YSL-AUD-FIX-CRASH')?.alertedAt);
  assert.match(reports[0]!, /interrupted.*may be partially applied/i);
  await recover();
  assert.equal(reports.length, 1);
  resolveOpenLeagueReconciliationTickets(f.db, 'guild');
  await recover();
  assert.equal(reports.length, 1);
  f.db.close();
});

test('saved swap intents are unchanged and one-way intents reject invalid or stale participants', () => {
  const current = snapshot();
  assert.deepEqual(buildLeagueIntentPlan('["trade","one","two"]', current), buildTradePlan(current, 'one', 'two'));
  const intent = '["trade-one-way","one","team-b"]';
  assert.deepEqual(buildLeagueIntentPlan(intent, current).playerIds, ['one']);
  assert.throws(() => buildLeagueIntentPlan('["trade-one-way","one",null]', current), /Invalid saved/);
  assert.throws(() => buildOneWayTradePlan(current, 'free', 'team-b'), /not rostered/);
  assert.throws(() => buildOneWayTradePlan(current, 'one', 'team-a'), /already on the receiving team/);
  assert.throws(() => buildOneWayTradePlan(current, 'one', 'missing'), /not an active/);
  current.teams[1]!.division = 'Alfheim';
  assert.throws(() => buildLeagueIntentPlan(intent, current), /Cross-division/);
  current.teams[1]!.division = 'Vanaheim';
  current.names[1]!.currentLeagueName = 'One';
  assert.throws(() => buildLeagueIntentPlan(intent, current), /already used/);
  current.discordMembers.shift();
  assert.throws(() => buildLeagueIntentPlan(intent, current), /not currently in the Discord server/);
});

test('one-way execution is idempotent and uncertain role or Sheet writes never replay', async () => {
  for (const failure of ['none', 'role', 'sheet', 'stale', 'permission'] as const) {
    const f = fixture(failure === 'sheet' ? new LeagueSheetReconciliationRequiredError('Response lost') : undefined);
    try {
      const intent = '["trade-one-way","one","team-b"]';
      const plan = buildLeagueIntentPlan(intent, f.current);
      const announcement = buildLeagueAnnouncement(plan, 'Staff')!;
      assert.match(announcement.description, /\*\*One\*\*.*team-a.*team-b/);
      assert.match(announcement.description, /No player moves in return/);
      assert.doesNotMatch(announcement.description, /undefined|Two|reinstat/i);
      const reference = 'one-way-' + failure;
      const input = {
        db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'staff', actorName: 'Staff',
        freeAgentRoleId: 'free-agent', now: new Date('2026-11-03T17:00:00Z'), jobReference: reference,
        buildPlan: (current: LeagueSnapshot) => buildLeagueIntentPlan(intent, current),
        expectedPlanFingerprint: leagueTransactionPlanFingerprint(plan),
        sheets: { ...f.sheets, assertOneWayTradeDestination: async () => {} },
        discord: { ...f.discord,
          validateOneWayTradeRoles: async () => {
            if (failure === 'permission') throw new LeagueMutationValidationError('Missing role permission');
          },
          applyRoleChange: async (change: { discordId: string }) => {
            await f.discord.applyRoleChange(change);
            if (failure === 'role') throw Object.assign(new Error('Role response lost'), { reconciliationRequired: true });
          },
        },
      };
      if (failure === 'stale') f.current.teams[1]!.teamRole = 'Changed after preview';
      if (failure === 'none') {
        await executeLeagueTransaction(input);
        await executeLeagueTransaction(input);
        assert.equal(getLeagueTransaction(f.db, reference)?.status, 'completed');
        assert.equal(f.events.filter(event => event === 'announce').length, 1);
        assert.equal(f.events.filter(event => event === 'history').length, 1);
        assert.deepEqual(f.events.filter(event => event.startsWith('discord:')), ['discord:one']);
      } else {
        await assert.rejects(() => executeLeagueTransaction(input));
        if (failure === 'stale' || failure === 'permission') {
          assert.equal(getLeagueTransaction(f.db, reference), undefined);
          assert.ok(!f.events.includes('discord:one'));
        } else {
          assert.equal(getLeagueTransaction(f.db, reference)?.status, 'reconciliation_required');
          await reconcilePendingLeagueTransactions(input);
          await assert.rejects(() => executeLeagueTransaction(input));
          assert.deepEqual(f.events.filter(event => event.startsWith('discord:')), ['discord:one']);
        }
        assert.ok(!f.events.includes('announce') && !f.events.includes('history'));
      }
    } finally { f.db.close(); }
  }
});

// #200: Faye is a Svartalfheim free agent on Niflheim team N1.
function addNiflheim(current: LeagueSnapshot): void {
  current.teams.push(
    { teamKey: 'Svartalfheim|S', franchise: 'S', division: 'Svartalfheim', teamRoleId: 'team-s', teamRole: 'S SD', divisionRoleId: 'division-s', active: true },
    { teamKey: 'Niflheim|N1', franchise: 'N1', division: 'Niflheim', teamRoleId: 'team-n1', teamRole: 'N1 ND', divisionRoleId: 'division-n', active: true },
    { teamKey: 'Niflheim|N2', franchise: 'N2', division: 'Niflheim', teamRoleId: 'team-n2', teamRole: 'N2 ND', divisionRoleId: 'division-n', active: true },
  );
  current.rosters.push({ sheetRow: 8, division: 'Niflheim', franchise: 'N1', teamRoleId: 'team-n1', team: 'N1 ND', discordId: 'faye', player: 'Faye', rosterStatus: 'Player' });
  current.names.push({ sheetRow: 9, discordId: 'faye', currentLeagueName: 'Faye', knownName: 'Faye', nameStatus: 'Current Discord Name', division: 'Svartalfheim', franchise: '', leagueStatus: 'Free Agent' });
  current.discordMembers.push({ discordId: 'faye', displayName: 'Faye', roleIds: ['free-agent', 'division-s', 'team-n1', 'division-n'] });
  current.publicRosters.Svartalfheim = { teams: { S: [] }, freeAgents: ['Faye'] };
  current.publicRosters.Niflheim = { teams: { N1: ['Faye'], N2: [] }, freeAgents: [] };
}

test('Niflheim moves run through the worker with layered role states and keep the Free Agent role (#200)', async () => {
  for (const [label, build, add] of [
    ['drop', (current: LeagueSnapshot) => buildDropPlan(current, 'faye'), null],
    ['transfer', (current: LeagueSnapshot) => buildOneWayTradePlan(current, 'faye', 'team-n2'), 'team-n2'],
  ] as const) {
    const f = fixture();
    addNiflheim(f.current);
    const seen: unknown[] = [];
    const discord = {
      ...f.discord,
      validateOneWayTradeRoles: async () => {},
      applyRoleChange: async (change: { discordId: string; remove: string[]; add: string[] }, before: LeagueRoleState, after: LeagueRoleState) => {
        seen.push({ change, before: before.layered?.expectedTeamRoleId, after: after.layered?.expectedTeamRoleId,
          freeAgent: [before.expectsFreeAgent, after.expectsFreeAgent], pinned: before.observedManagedRoleIds });
      },
    };
    const sheets = { ...f.sheets, assertOneWayTradeDestination: async () => {} };
    const result = await executeLeagueTransaction({
      db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
      freeAgentRoleId: 'free-agent', now: new Date('2026-11-05T17:00:00-05:00'), sheets, discord,
      buildPlan: build, expectedPlanFingerprint: leagueTransactionPlanFingerprint(build(f.current)),
    });
    assert.deepEqual(seen, [{
      change: { discordId: 'faye', remove: add ? ['team-n1'] : ['team-n1', 'division-n'], add: add ? [add] : [] },
      // A transfer pins the unchanged primary roles, which selects singular cache-safe role writes.
      before: 'team-n1', after: add, freeAgent: [true, true], pinned: add ? ['free-agent', 'division-s'] : undefined,
    }], label);
    assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed', label);
    f.db.close();
  }
});

test('a Niflheim drop announcement says the player leaves the team, not that they enter free agency (#200)', () => {
  const current = snapshot();
  addNiflheim(current);
  assert.match(buildLeagueAnnouncement(buildDropPlan(current, 'faye'), 'Admin')!.description, /\*\*Faye\*\* \(<@faye>\) leaves <@&team-n1>\.$/);
  assert.match(buildLeagueAnnouncement(buildPickupPlan(current, 'free', 'team-a'), 'Admin')!.description, /leaves free agency to join/);
});

test('a chosen division is saved as an optional fourth intent element; older intents are unchanged (#200)', () => {
  const current = snapshot();
  addNiflheim(current);
  assert.deepEqual(buildLeagueIntentPlan('["drop","faye",null,"Niflheim"]', current), buildDropPlan(current, 'faye', undefined, 'Niflheim'));
  assert.deepEqual(buildLeagueIntentPlan('["drop","one",null]', current), buildDropPlan(current, 'one'));
  assert.throws(() => buildLeagueIntentPlan('["drop","faye",null,"Midgard"]', current), /Unsupported league division/);
});

test('a departed Svartalfheim free agent on a Niflheim team leaves both lists through the worker (#200)', async () => {
  const f = fixture();
  addNiflheim(f.current);
  f.current.discordMembers = f.current.discordMembers.filter((entry) => entry.discordId !== 'faye');
  const build = (current: LeagueSnapshot) => buildDeparturePlan(current, 'faye');
  const plan = build(f.current);
  assert.deepEqual(plan.publicChanges.map((change) => `${change.division}:${change.area}`), ['Niflheim:team', 'Svartalfheim:free-agent']);
  assert.deepEqual(plan.discordRoleChanges, []);
  const result = await executeLeagueTransaction({
    db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'admin', actorName: 'Admin',
    freeAgentRoleId: 'free-agent', now: new Date('2026-11-05T17:00:00-05:00'), sheets: f.sheets, discord: f.discord,
    buildPlan: build, expectedPlanFingerprint: leagueTransactionPlanFingerprint(plan),
  });
  assert.ok(f.events.includes('discord-absence:faye'));
  assert.equal(getLeagueTransaction(f.db, result.reference)?.status, 'completed');
  f.db.close();
});

for (const variant of ['trade', 'one-way', 'drop', 'self-drop', 'absent-self-drop', 'departure', 'pickup', 'rename', 'nickname'] as const) {
  for (const revoked of [false, true]) test(`final authorization after suspended preflight: ${variant}, revoked=${revoked}`, async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let allowed = true;
    let authorizations = 0;
    let memberReads = 0;
    const current = f.current;
    if (variant === 'departure' || variant === 'absent-self-drop')
      current.discordMembers = current.discordMembers.filter(member => member.discordId !== 'one');
    current.discordMembers.forEach(member => { member.nickname = null; });
    if (variant === 'rename') current.discordMembers[0]!.displayName = 'One Prime';
    const plan = variant === 'trade' ? buildTradePlan(current, 'one', 'two')
      : variant === 'one-way' ? buildOneWayTradePlan(current, 'one', 'team-b')
      : variant === 'drop' ? buildDropPlan(current, 'one', 'free')
      : variant === 'self-drop' || variant === 'absent-self-drop' ? buildSelfDropPlan(current, 'one', 'free')
      : variant === 'departure' ? buildDeparturePlan(current, 'one')
      : variant === 'pickup' ? buildPickupPlan(current, 'free', 'team-a')
      : variant === 'nickname' ? buildStaffRenamePlan(current, 'one', 'One Prime')
      : buildRenamePlan(current, 'one', 'One Prime');
    const suspend = async () => { entered(); await barrier; };
    const discord = { ...f.discord,
      getMembers: async () => { memberReads++; return current.discordMembers; },
      validateOneWayTradeRoles: async () => {},
      validateRoleState: suspend,
      validateDisplayName: suspend,
      validateNicknameChange: suspend,
      validateMemberAbsent: suspend,
      applyNicknameChange: async () => { f.events.push('nickname-write'); },
      verifyNicknameChange: async () => {}, rollbackNicknameChange: async () => {},
    };
    try {
      const result = executeLeagueTransaction({ db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'staff', actorName: 'Staff',
        freeAgentRoleId: 'free-agent', now: new Date(), sheets: { ...f.sheets, assertOneWayTradeDestination: async () => {} }, discord, buildPlan: () => plan,
        jobReference: 'final-auth', expectedPlanFingerprint: leagueTransactionPlanFingerprint(plan),
        authorizeBeforeWrite: async () => { authorizations++; if (!allowed) throw new LeagueMutationValidationError('Access revoked'); } });
      await waiting;
      if (revoked) allowed = false;
      release();
      if (revoked) {
        await assert.rejects(result, /Access revoked/);
        assert.equal(getLeagueTransaction(f.db, 'final-auth'), undefined);
        assert.equal(f.events.some(event => /^(discord:|sheet-apply|nickname-write|announce|history)/.test(event)), false);
      } else {
        await result;
        assert.equal(getLeagueTransaction(f.db, 'final-auth')?.status, 'completed');
      }
      assert.equal(authorizations, 1);
      assert.equal(memberReads, 1);
    } finally { release(); f.db.close(); }
  });
}

test('permission failure after a role write retains ambiguous transaction evidence and never replays it', async () => {
  const f = fixture();
  let allowed = true;
  const discord = { ...f.discord, applyRoleChange: async (change: { discordId: string }) => {
    if (!allowed) throw Object.assign(Error('Permission lost after the first role write'), { reconciliationRequired: true });
    await f.discord.applyRoleChange(change);
    allowed = false;
  } };
  try {
    await assert.rejects(() => executeLeagueTransaction({ db: f.db, operationScope: f.db, guildId: 'guild', actorUserId: 'staff', actorName: 'Staff',
      freeAgentRoleId: 'free-agent', now: new Date(), sheets: f.sheets, discord,
      buildPlan: current => buildTradePlan(current, 'one', 'two'), jobReference: 'partial-auth',
      authorizeBeforeWrite: async () => { assert.equal(allowed, true); } }));
    assert.equal(getLeagueTransaction(f.db, 'partial-auth')?.status, 'reconciliation_required');
    assert.ok(f.events.includes('discord:one'));
    assert.equal(f.events.some(event => event.startsWith('rollback:')), false);
    const writes = [...f.events];
    await reconcilePendingLeagueTransactions({ db: f.db, sheets: f.sheets, discord: f.discord });
    assert.equal(getLeagueTransaction(f.db, 'partial-auth')?.status, 'reconciliation_required');
    assert.deepEqual(f.events, writes);
  } finally { f.db.close(); }
});
