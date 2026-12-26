import { listIncompleteLeagueAuditRepairs } from '../db/repositories/leagueAuditRepairs.js';
import { listLeagueFindings, replaceFullLeagueFindings } from '../db/repositories/leagueVerifiedState.js';
import { listUnfinishedLeagueMutationJobs, dismissResolvedRepairReviews } from '../db/repositories/leagueJobs.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { auditLeagueRoster, type LeagueSnapshot } from '../domain/leagueOperations.js';
import {
  beginDirtyLeagueAudit,
  confirmLeagueAuditCard,
  getLeagueAuditState,
  markLeagueAuditSendAttempted,
  setLeagueAuditNextRunAt,
  settleLeagueAuditCard,
  type PersistedLeagueOpsCard,
  noteLeagueCheck,
  noteCleanFullLeagueAudit,
  noteLeaguePanelRepost,
  recordLeaguePanelEdit,
} from '../db/repositories/leagueAudits.js';
import {
  recordLeagueAudit,
  resolveOpenLeagueReconciliationTickets,
  listOpenLeagueReconciliationTickets,
  listLeagueMutationProblems,
  listResolvedLeagueAlertReferences,
  markLeagueAlertCleaned,
  getLegacyLeagueAlertCleanupCutoff,
  wasLeagueAlertCleaned,
} from '../db/repositories/leagueOperations.js';
import { LeagueSheetInputError, type LoadedLeagueSnapshot } from './leagueSheets.js';
import { runCoalescedLeagueAudit } from './leagueOperationCoordinator.js';
import { humanizeLeagueAuditIssues } from './leagueAuditPresentation.js';
import { LeagueMemberGatewayThrottleError, LeagueMemberSnapshotUnavailableError, type LeagueMemberReadOptions } from './leagueMemberReads.js';
import { DRAFT_PICK_FEATURE, draftPickHealthFinding, type DraftPickHealth } from './draftPickTracking.js';
import { replaceLeagueFindings } from '../db/repositories/leagueVerifiedState.js';
import { buildLeagueStatusSnapshot, buildOffSeasonCard } from './leagueStatusSnapshot.js';
import { getLeagueSeasonState, isLeagueOffSeason } from '../db/repositories/leagueSeasons.js';

export type LeagueAuditCard = PersistedLeagueOpsCard;

export interface LeagueAuditCardPort {
  deleteResolvedAlerts?(references: string[]): Promise<void>;
  deleteLegacyResolvedAlerts?(verifiedBefore: string, previouslyScannedBefore?: string): Promise<void>;
  findByReference(reference: string): Promise<string | undefined>;
  send(card: LeagueAuditCard, reference: string): Promise<string>;
  delete(messageId: string): Promise<void>;
  edit?(messageId: string, card: LeagueAuditCard, reference: string): Promise<void>;
}

type Input = {
  db: Database.Database;
  operationScope: object;
  guildId: string;
  trigger: 'startup' | 'scheduled';
  now: Date;
  freeAgentRoleId: string;
  members: { getMembers(options?: LeagueMemberReadOptions): Promise<LeagueSnapshot['discordMembers']> };
  allowObservedMembers?: boolean;
  sheets: { load(members: LeagueSnapshot['discordMembers'], freeAgentRoleId: string): Promise<LoadedLeagueSnapshot>;
    checkDraftPickHealth?(): Promise<DraftPickHealth> };
  cards: LeagueAuditCardPort;
  freshAfterRecovery?: boolean;
};

const LEAGUE_TIMEZONE = 'America/New_York';
type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function zonedParts(date: Date): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: LEAGUE_TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function localTimeToUtc(parts: ZonedParts): Date {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  let guess = target;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const observed = zonedParts(new Date(guess));
    const observedValue = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const difference = target - observedValue;
    if (difference === 0) break;
    guess += difference;
  }
  return new Date(guess);
}

export function nextLeagueAuditAt(now: Date): Date {
  const current = zonedParts(now);
  const localDay = new Date(Date.UTC(current.year, current.month - 1, current.day));
  const beforeSix = current.hour < 6;
  if (!beforeSix) localDay.setUTCDate(localDay.getUTCDate() + 1);
  return localTimeToUtc({
    year: localDay.getUTCFullYear(),
    month: localDay.getUTCMonth() + 1,
    day: localDay.getUTCDate(),
    hour: 6,
    minute: 0,
    second: 0,
  });
}

function auditDate(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: LEAGUE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export async function recoverPendingLeagueAudit(input: Pick<Input, 'db' | 'guildId' | 'cards'>): Promise<boolean> {
  let state = getLeagueAuditState(input.db, input.guildId);
  if (!state || state.phase === 'settled') return false;
  if (state.phase === 'send_pending') {
    let messageId = state.sendAttempted ? await input.cards.findByReference(state.runReference) : undefined;
    if (!messageId) {
      markLeagueAuditSendAttempted(input.db, input.guildId, state.runReference);
      const card = state.pendingCard ?? buildLeagueStatusSnapshot({ result: state.result, problems: state.findings.length, unfinished: 0, lastFullAt: state.lastFullAt });
      messageId = await input.cards.send(card, state.runReference);
    }
    confirmLeagueAuditCard(input.db, input.guildId, state.runReference, messageId);
    state = getLeagueAuditState(input.db, input.guildId)!;
  }
  if (state.phase === 'delete_pending') {
    if (state.staleMessageId) await input.cards.delete(state.staleMessageId);
    settleLeagueAuditCard(input.db, input.guildId, state.runReference);
  }
  return true;
}

export async function refreshLeagueOpsPanel(
  input: Pick<Input, 'db' | 'guildId' | 'cards'> & { now: Date; repost?: boolean; repostQueuedAt?: string },
): Promise<string | undefined> {
  const recovered = await recoverPendingLeagueAudit(input);
  // Recovery already completed the pending replacement. Refresh its content,
  // but never start a second replacement during the same heartbeat retry.
  if (recovered && input.repost) noteLeaguePanelRepost(input.db, input.guildId, input.now);
  if (recovered && !input.cards.edit)
    return getLeagueAuditState(input.db, input.guildId)?.currentMessageId ?? undefined;
  const cleanupResolvedAlerts = async () => {
    const resolvedAlerts = listResolvedLeagueAlertReferences(input.db, input.guildId);
    if (resolvedAlerts.length && input.cards.deleteResolvedAlerts) {
      await input.cards.deleteResolvedAlerts(resolvedAlerts);
      for (const reference of resolvedAlerts) markLeagueAlertCleaned(input.db, input.guildId, reference);
    }
    const auditState = getLeagueAuditState(input.db, input.guildId);
    const verifiedAt = auditState?.lastCleanFullAt === auditState?.lastFullAt ? auditState?.lastCleanFullAt : undefined;
    if (result === 'clean' && verifiedAt && input.cards.deleteLegacyResolvedAlerts) {
      const checkpoint = `legacy-alerts-before:${verifiedAt}`;
      if (!wasLeagueAlertCleaned(input.db, input.guildId, checkpoint)) {
        await input.cards.deleteLegacyResolvedAlerts(verifiedAt, getLegacyLeagueAlertCleanupCutoff(input.db, input.guildId));
        markLeagueAlertCleaned(input.db, input.guildId, checkpoint);
      }
    }
  };
  const prior = getLeagueAuditState(input.db, input.guildId);
  const alreadyReposted = input.repostQueuedAt && prior?.lastRepostAt
    && Date.parse(prior.lastRepostAt) >= Date.parse(input.repostQueuedAt);
  const season = getLeagueSeasonState(input.db, input.guildId);
  const offSeason = season?.phase === 'off-season';
  // Old checks and tickets do not count while rosters are disconnected.
  const resources = offSeason ? [] : listLeagueFindings(input.db, input.guildId);
  const issues = [
    ...new Set(resources.filter((entry) => entry.resourceKey !== 'connection' && entry.resourceKey !== DRAFT_PICK_FEATURE).flatMap((entry) => entry.findings)),
  ];
  const tickets = offSeason ? [] : listOpenLeagueReconciliationTickets(input.db, input.guildId);
  for (const ticket of tickets) if (!issues.includes(ticket.summary)) issues.push(ticket.summary);
  const mutationProblems = listLeagueMutationProblems(input.db, input.guildId);
  const jobs = listUnfinishedLeagueMutationJobs(input.db, input.guildId).filter(job => ['transaction', 'repair', 'account-replacement'].includes(job.type));
  const unfinished = new Set([...jobs.map(job => job.reference), ...mutationProblems, ...listIncompleteLeagueAuditRepairs(input.db).filter(repair => repair.guildId === input.guildId).map(repair => repair.reference)]);
  const errorState = resources.some((entry) => entry.resourceKey === 'connection');
  const result = errorState ? 'error' : issues.length || unfinished.size ? 'dirty' : 'clean';
  const reference = `YSL-AUD-${randomUUID().slice(0, 8).toUpperCase()}`;
  const card = offSeason
    ? buildOffSeasonCard({ seasonNumber: season.seasonNumber, unfinished: (input.db.prepare(`SELECT COUNT(*) n FROM league_jobs
        WHERE guild_id=? AND type='season' AND dismissed_at IS NULL
        AND status IN ('QUEUED','RETRYING','LOADING','VALIDATING','APPLYING','VERIFYING','RECONCILIATION_REQUIRED')`)
        .get(input.guildId) as { n: number }).n })
    : buildLeagueStatusSnapshot({ result, problems: issues.length, unfinished: unfinished.size,
      lastFullAt: prior?.lastFullAt, draftFindings: resources.find(entry => entry.resourceKey === DRAFT_PICK_FEATURE)?.findings });
  if (prior?.currentMessageId && (!input.repost || offSeason || recovered || alreadyReposted) && input.cards.edit) {
    await input.cards.edit(prior.currentMessageId, card, reference);
    recordLeaguePanelEdit(input.db, {
      guildId: input.guildId,
      messageId: prior.currentMessageId,
      result,
      findings: issues,
      reference,
      at: input.now,
      card,
    });
    if (offSeason && input.repost) noteLeaguePanelRepost(input.db, input.guildId, input.now);
    await cleanupResolvedAlerts();
    return prior.currentMessageId;
  }
  beginDirtyLeagueAudit(input.db, {
    guildId: input.guildId,
    result,
    findings: issues,
    runReference: reference,
    runAt: input.now.toISOString(),
    trigger: 'scheduled',
    card,
  });
  await recoverPendingLeagueAudit(input);
  noteLeaguePanelRepost(input.db, input.guildId, input.now);
  await cleanupResolvedAlerts();
  return getLeagueAuditState(input.db, input.guildId)?.currentMessageId ?? undefined;
}

async function checkLeagueAudit(input: Input): Promise<{ status: 'clean' | 'dirty' | 'error'; issues: string[] }> {
  let issues: string[];
  let result: 'clean' | 'dirty' | 'error';
  let source: 'Discord' | 'Google Sheets' = 'Discord';
  // Off-season: nothing is saved and no passed check is recorded.
  const offSeason = () => isLeagueOffSeason(input.db, input.guildId);
  const skipped = { status: 'clean' as const, issues: [] };
  if (offSeason()) return skipped;
  try {
    const members = await input.members.getMembers({ observation: input.allowObservedMembers === true });
    source = 'Google Sheets';
    const loaded = await input.sheets.load(members, input.freeAgentRoleId);
    const diagnostics = auditLeagueRoster(loaded.snapshot);
    issues = humanizeLeagueAuditIssues(loaded.snapshot, diagnostics);
    result = issues.length ? 'dirty' : 'clean';
    if (offSeason()) return skipped;
    replaceFullLeagueFindings(input.db, input.guildId, loaded.snapshot, diagnostics,
      diagnostics.map((diagnostic) => humanizeLeagueAuditIssues(loaded.snapshot, [diagnostic])[0]!), input.now);
    if (input.sheets.checkDraftPickHealth) {
      const health = await input.sheets.checkDraftPickHealth();
      replaceLeagueFindings(input.db, input.guildId, DRAFT_PICK_FEATURE, [draftPickHealthFinding(health, input.now)], input.now);
    }
    dismissResolvedRepairReviews(input.db, input.guildId, issues);
  } catch (error) {
    console.error('League roster audit could not read every source:', error);
    if (offSeason()) return skipped;
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
    issues =
      error instanceof LeagueMemberGatewayThrottleError || error instanceof LeagueMemberSnapshotUnavailableError
        ? [error.message]
        : error instanceof LeagueSheetInputError
        ? [
            `**What happened:** ${error.operationalSummary}`,
            `**What to do:** ${error.operationalNext}`,
          ]
        : status === 429 && source === 'Google Sheets'
          ? [
              'Google Sheets asked Rat to wait before checking again. No roster changes were made by this check.',
            ]
          : status === 503 && source === 'Google Sheets'
            ? ['Google Sheets is temporarily unavailable. No roster changes were made by this check.']
            : status === 429 && source === 'Discord'
              ? ['Discord asked Rat to wait before checking again. No roster changes were made by this check.']
              : [
                'Rat could not check all Discord members and roster sheets. No roster changes were made by this check.',
              ];
    result = 'error';
    const { replaceLeagueFindings } = await import('../db/repositories/leagueVerifiedState.js');
    replaceLeagueFindings(input.db, input.guildId, 'connection', issues, input.now);
  }
  recordLeagueAudit(input.db, {
    guildId: input.guildId,
    auditDate: auditDate(input.now),
    status: result === 'clean' ? 'passed' : 'failed',
    issues,
  });
  if (result === 'clean') resolveOpenLeagueReconciliationTickets(input.db, input.guildId);
  // Create durable panel state even before the first Discord delivery.
  if (!getLeagueAuditState(input.db, input.guildId)) {
    const initialCard = buildLeagueStatusSnapshot({ result, problems: result === 'error' ? 0 : issues.length, unfinished: 0,
      lastFullAt: result === 'error' ? undefined : input.now.toISOString(),
      draftFindings: listLeagueFindings(input.db, input.guildId).find(entry => entry.resourceKey === DRAFT_PICK_FEATURE)?.findings });
    beginDirtyLeagueAudit(input.db, {
      guildId: input.guildId,
      result,
      findings: issues,
      runReference: `YSL-AUD-${randomUUID().slice(0, 8)}`,
      runAt: input.now.toISOString(),
      trigger: input.trigger,
      card: initialCard,
    });
  }
  if (result !== 'error') noteLeagueCheck(input.db, input.guildId, 'full', input.now);
  if (result === 'clean') noteCleanFullLeagueAudit(input.db, input.guildId, input.now);
  return { status: result, issues };
}

async function runLeagueAuditOnce(
  input: Input & { deferPresentation?: boolean },
): Promise<{ status: 'clean' | 'dirty' | 'error'; issues: string[]; cardId?: string }> {
  if (!input.deferPresentation) {
    const recovered = await recoverPendingLeagueAudit(input);
    if (recovered && !input.freshAfterRecovery && !isLeagueOffSeason(input.db, input.guildId)) {
      const state = getLeagueAuditState(input.db, input.guildId)!;
      return { status: state.result, issues: state.findings, cardId: state.currentMessageId ?? undefined };
    }
  }
  const result = await runCoalescedLeagueAudit(input.operationScope, input.guildId, () => checkLeagueAudit(input));
  if (input.deferPresentation) return result;
  return { ...result, cardId: await refreshLeagueOpsPanel({ ...input, repost: !input.cards.edit }) };
}

const activeAudits = new WeakMap<
  object,
  Map<string, Promise<{ status: 'clean' | 'dirty' | 'error'; issues: string[]; cardId?: string }>>
>();
export function runLeagueAudit(
  input: Input & { deferPresentation?: boolean },
): Promise<{ status: 'clean' | 'dirty' | 'error'; issues: string[]; cardId?: string }> {
  let guilds = activeAudits.get(input.operationScope);
  if (!guilds) {
    guilds = new Map();
    activeAudits.set(input.operationScope, guilds);
  }
  const active = guilds.get(input.guildId);
  if (active) return active;
  const run = runLeagueAuditOnce(input);
  guilds.set(input.guildId, run);
  void run
    .finally(() => {
      if (guilds!.get(input.guildId) === run) guilds!.delete(input.guildId);
    })
    .catch(() => undefined);
  return run;
}

type TimerHandle = { unref?(): unknown };

export function startLeagueAuditWorker(input: {
  db: Database.Database;
  guildId: string;
  run(): Promise<void>;
  now?: () => Date;
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}): () => void {
  const now = input.now ?? (() => new Date());
  const setTimer = input.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimer = input.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  let timer: TimerHandle | undefined;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    const current = now();
    const next = nextLeagueAuditAt(current);
    setLeagueAuditNextRunAt(input.db, input.guildId, next.toISOString());
    timer = setTimer(
      () => {
        void input
          .run()
          .catch((error) => console.error('Daily league roster audit failed:', error))
          .finally(schedule);
      },
      Math.max(0, next.getTime() - current.getTime()),
    );
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimer(timer);
    setLeagueAuditNextRunAt(input.db, input.guildId, null);
  };
}
