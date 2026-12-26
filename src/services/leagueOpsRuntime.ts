import { buildVerifiedTransactionIntent } from './leagueReinstatement.js';
import type Database from 'better-sqlite3';
import { type Client, type Guild } from 'discord.js';
import { hasAccess } from './authorization.js';
import {
  getLeagueTransaction,
  listOpenLeagueReconciliationTickets,
  listLeagueMutationProblems,
  hasPendingLeagueDeliveries,
  markLeagueReconciliationTicketAlerted,
} from '../db/repositories/leagueOperations.js';
import { getLeagueAuditRepair, markLeagueAuditRepairReconciliationRequired } from '../db/repositories/leagueAuditRepairs.js';
import { listActionableLeagueJobs, transitionLeagueJob } from '../db/repositories/leagueJobs.js';
import {
  getVerifiedLeagueMember,
  listLeagueFindings,
  listVerifiedLeagueMemberIds,
} from '../db/repositories/leagueVerifiedState.js';
import {
  executeLeagueTransaction,
  LeagueReconciliationTicketError,
  LeagueTransactionPreviewChangedError,
  reconcilePendingLeagueTransactions,
} from './leagueTransactions.js';
import {
  executeLeagueAuditRepair,
  LeagueAuditRepairNoWriteError,
  LeagueAuditRepairStaleError,
  type LeagueAuditResolutionAction,
} from './leagueAuditResolution.js';
import { LeagueMutationValidationError } from '../domain/leagueOperations.js';
import { type LeagueTransactionIntent } from './leagueTransactionIntent.js';
import { LeagueJobBlockedError, LeagueJobWorker, registerLeagueJobWorker } from './leagueJobWorker.js';
import { checkLeagueMember, scheduleDirtyLeagueCheck, startLeaguePanelHeartbeat } from './leagueReconciliation.js';
import { refreshLeagueOpsPanel, runLeagueAudit, type LeagueAuditCardPort } from './leagueAudit.js';
import { createLeagueAuditCardPort } from './leagueAuditDiscord.js';
import { DiscordLeagueGateway } from './leagueDiscord.js';
import { getValidatedStaffChannel } from './operationalErrors.js';
import type { LeagueSheetsService } from './leagueSheets.js';
import { registerLeagueRepairRecovery, reconcileLeagueRepairRecord } from './leagueRepairRecovery.js';
import type { SeasonJobPayload } from '../domain/seasonPlans.js';
import { isLeagueOffSeason } from '../db/repositories/leagueSeasons.js';
import type { SeasonSheetsService } from './seasonSheets.js';
import { runSeasonJob } from './seasonJobs.js';
import { LeagueAccountReplacementService } from './leagueAccountReplacement.js';
import { DRAFT_PICK_FEATURE, draftPickHealthFinding } from './draftPickTracking.js';
import { replaceLeagueFindings } from '../db/repositories/leagueVerifiedState.js';
export type LeagueRepairIntent = {
  actorUserId: string;
  actorName: string;
  auditReference: string;
  expectedFinding: string;
  expectedRepairFingerprint?: string;
  action: LeagueAuditResolutionAction;
  reconcileReference?: string;
  expectedRecoveryFingerprint?: string;
};
type LeagueOpsSheets = Pick<
  LeagueSheetsService,
  'load' | 'loadMember' | 'assertUnchanged' | 'prepare' | 'apply' | 'appendTransactionHistory'
> & Partial<Pick<LeagueSheetsService, 'prepareAccountReplacement' | 'assertAccountReplacementUnchanged'
  | 'applyAccountReplacement' | 'verifyAccountReplacement' | 'checkDraftPickHealth' | 'lastDraftPickHealth' | 'readTransactionHistory'>>;
export function createLeagueOpsRuntime(input: {
  db: Database.Database;
  operationScope: object;
  client: Client;
  guild: Guild;
  sheets: LeagueOpsSheets;
  freeAgentRoleId: string;
  transactionsChannelId: string;
  discord?: DiscordLeagueGateway;
  seasonSheets?: Pick<SeasonSheetsService, 'applyReset'>;
  cards?: LeagueAuditCardPort;
}): { worker: LeagueJobWorker; accountReplacement: LeagueAccountReplacementService; stop(): void } {
  const { db, operationScope, guild, sheets, freeAgentRoleId } = input;
  const guildId = guild.id;
  const discord = input.discord ?? new DiscordLeagueGateway(guild, input.transactionsChannelId, {},
    () => getValidatedStaffChannel(input.client, db, guildId));
  const cards = input.cards ?? createLeagueAuditCardPort(input.client, db, guildId);
  registerLeagueRepairRecovery({ db, operationScope, guildId, sheets, members: discord, freeAgentRoleId });
  let worker: LeagueJobWorker;
  const refresh = () => {
    const observed = sheets.lastDraftPickHealth;
    if (observed && !isLeagueOffSeason(db, guildId)) replaceLeagueFindings(db, guildId, DRAFT_PICK_FEATURE,
      [draftPickHealthFinding(observed.health, observed.checkedAt)], observed.checkedAt);
    worker.enqueue('panel', {}, 'panel', 500);
    scheduleDirtyLeagueCheck(db, worker);
  };
  const requireSeason = () => {
    if (isLeagueOffSeason(db, guildId)) throw new LeagueJobBlockedError('BLOCKED_REVIEW',
      'It is the off-season, so rosters are not connected. No changes were made.');
  };
  const authorize = async (actorUserId: string, policy: 'OPERATIONS' | 'ADMIN' = 'OPERATIONS') => {
    const member = await guild.members.fetch({ user: actorUserId, force: true });
    if (!hasAccess(member, policy))
      throw new LeagueJobBlockedError(
        'BLOCKED_REVIEW',
        'The approving administrator no longer has access. Ask a league administrator to review this operation.',
      );
  };
  const requireReplacementSheets = <K extends 'prepareAccountReplacement' | 'assertAccountReplacementUnchanged' | 'applyAccountReplacement' | 'verifyAccountReplacement'>(key: K): NonNullable<LeagueOpsSheets[K]> => {
    const method = sheets[key];
    if (!method) throw new LeagueJobBlockedError('BLOCKED_REVIEW', 'The account replacement sheet adapter is unavailable. No changes were made.');
    return method.bind(sheets) as NonNullable<LeagueOpsSheets[K]>;
  };
  const accountReplacement = new LeagueAccountReplacementService({ db, operationScope, guildId, freeAgentRoleId, discord, authorize,
    sheets: { load: sheets.load.bind(sheets),
      prepareAccountReplacement: (...args) => requireReplacementSheets('prepareAccountReplacement')(...args),
      assertAccountReplacementUnchanged: (...args) => requireReplacementSheets('assertAccountReplacementUnchanged')(...args),
      applyAccountReplacement: (...args) => requireReplacementSheets('applyAccountReplacement')(...args),
      verifyAccountReplacement: (...args) => requireReplacementSheets('verifyAccountReplacement')(...args) },
    enqueue: (intent, key) => worker.enqueue('account-replacement', intent, key) });
  const audit = async (trigger: 'startup' | 'scheduled', allowObservedMembers = false) => {
    const result = await runLeagueAudit({
      db,
      operationScope,
      guildId,
      trigger,
      now: new Date(),
      freeAgentRoleId,
      members: discord,
      sheets,
      cards,
      deferPresentation: true,
      freshAfterRecovery: true,
      allowObservedMembers,
    });
    refresh();
    return result;
  };
  const targeted = async (discordId: string) => {
    await checkLeagueMember({
      db,
      operationScope,
      guildId,
      discordId,
      freeAgentRoleId,
      now: new Date(),
      members: discord,
      sheets,
    });
    refresh();
  };
  worker = new LeagueJobWorker(
    db,
    guildId,
    {
      season: async (job) => {
        const payload = job.payload as SeasonJobPayload;
        try {
          return await runSeasonJob({ db, operationScope, guildId, payload, sheets: input.seasonSheets, discord, lastAttempt: job.attemptCount >= 5,
            authorize: () => authorize(payload.actorUserId, 'ADMIN') });
        } finally { worker.enqueue('panel', {}, 'panel', 500); }
      },
      'account-replacement': async (job, phase) => {
        try {
          requireSeason();
          const result = await accountReplacement.execute(job, phase);
          // Presentation/finding refresh does not change the durable replacement result.
          worker.enqueue('audit', { trigger: 'scheduled' }, `replacement-audit:${job.reference}`);
          return result;
        } finally { refresh(); }
      },
      transaction: async (job, phase) => {
        const intent = job.payload as LeagueTransactionIntent;
        try {
          requireSeason();
          await authorize(intent.actorUserId);
          const result = await executeLeagueTransaction({
            db,
            operationScope,
            guildId,
            actorUserId: intent.actorUserId,
            actorName: intent.actorName,
            approvedAt: intent.approvedAt,
            freeAgentRoleId,
            now: new Date(),
            sheets,
            discord,
            buildPlan: (_snapshot, loaded) => buildVerifiedTransactionIntent({ db, guildId, sheets, selections: intent.selections, loaded }),
            authorizeBeforeWrite: () => authorize(intent.actorUserId),
            expectedPlanFingerprint: intent.expectedPlanFingerprint,
            jobReference: job.reference,
            onPhase: phase,
          });
          // One-way execution already verified the move. Run its follow-up full
          // audit separately so it does not immediately repeat the worker's read.
          if (intent.selections.startsWith('["trade-one-way",')) {
            worker.enqueue('audit', { trigger: 'scheduled' }, 'audit:one-way-trades', 60_000);
          } else {
            await audit('scheduled');
          }
          return result;
        } catch (error) {
          if (error instanceof LeagueTransactionPreviewChangedError) {
            // This fingerprint is reviewable but is not an approval for a changed mutation.
            throw new LeagueJobBlockedError('BLOCKED_REVIEW', error.message, { plan: error.plan });
          }
          const transaction = getLeagueTransaction(db, job.reference);
          if (transaction?.status === 'completed') return { reference: job.reference };
          if (transaction?.status === 'announcement_pending')
            throw new LeagueJobBlockedError(
              'RECONCILIATION_REQUIRED',
              'The roster change is complete; its public notice/history remains pending recovery.',
              { canonicalComplete: true, pendingDelivery: true },
            );
          if (
            transaction?.status === 'reconciliation_required' ||
            transaction?.status === 'applying_discord' ||
            transaction?.status === 'applying_sheets'
          )
            throw new LeagueJobBlockedError(
              'RECONCILIATION_REQUIRED',
              'This operation may be partial. Review Discord and the roster sheets before any further mutation.',
            );
          if (transaction?.status === 'failed')
            throw new LeagueJobBlockedError(
              'FAILED',
              'The operation failed safely. Review its reference before trying again.',
            );
          if (error instanceof LeagueMutationValidationError)
            throw new LeagueJobBlockedError('BLOCKED_REVIEW', error.message);
          if (error && typeof error === 'object' && 'leagueReconciliationTicket' in error) {
            // Saved actions now shows this stopped change to staff, so restart recovery
            // must not post the same (by then stale) ticket to staff-ops later.
            if (error instanceof LeagueReconciliationTicketError) markLeagueReconciliationTicketAlerted(db, error.reference);
            throw new LeagueJobBlockedError('BLOCKED_REVIEW', error instanceof Error ? error.message : String(error));
          }
          throw error;
        } finally {
          refresh();
        }
      },
      repair: async (job, phase) => {
        const intent = job.payload as LeagueRepairIntent;
        try {
          requireSeason();
          await authorize(intent.actorUserId);
          phase('VALIDATING');
          if (intent.reconcileReference) {
            await reconcileLeagueRepairRecord({ db, operationScope, guildId, sheets, members: discord, freeAgentRoleId,
              reference: intent.reconcileReference, expectedFingerprint: intent.expectedRecoveryFingerprint ?? '', actorUserId: intent.actorUserId,
              authorizeBeforeWrite: () => authorize(intent.actorUserId) });
            await audit('scheduled');
            return { reference: intent.reconcileReference, manuallyReconciled: true };
          }
          const result = await executeLeagueAuditRepair({
            ...intent,
            db,
            operationScope,
            guildId,
            now: new Date(),
            freeAgentRoleId,
            members: discord,
            sheets,
            discord,
            jobReference: job.reference,
            onApplying: () => phase('APPLYING'),
            authorizeBeforeWrite: () => authorize(intent.actorUserId),
          });
          phase('VERIFYING');
          await audit('scheduled');
          return result;
        } catch (error) {
          if (getLeagueAuditRepair(db, job.reference)?.status === 'completed') return { reference: job.reference };
          if (error instanceof LeagueAuditRepairStaleError) {
            await audit('scheduled');
            return { reference: job.reference, alreadyResolved: true };
          }
          if (error instanceof LeagueAuditRepairNoWriteError)
            throw new LeagueJobBlockedError('BLOCKED_REVIEW', error.message);
          throw error;
        } finally {
          refresh();
        }
      },
      targeted: async (job) => {
        if (isLeagueOffSeason(db, guildId)) return;
        await targeted((job.payload as { discordId: string }).discordId);
      },
      panel: async () => refreshLeagueOpsPanel({ db, guildId, cards, now: new Date() }),
      dirty: async () => {
        if (isLeagueOffSeason(db, guildId)) return;
        const findings = listLeagueFindings(db, guildId).filter(entry => entry.resourceKey !== DRAFT_PICK_FEATURE);
        const required = listActionableLeagueJobs(db, guildId).filter(
          (job) => job.status === 'RECONCILIATION_REQUIRED',
        );
        if (
          !findings.length &&
          !listOpenLeagueReconciliationTickets(db, guildId).length &&
          !listLeagueMutationProblems(db, guildId).length &&
          !hasPendingLeagueDeliveries(db, guildId) &&
          !required.length
        )
          return;
        // Public notices and history retain the existing durable retry contract.
        // This recovery function never replays interrupted role/sheet mutations.
        await reconcilePendingLeagueTransactions({ db, sheets, discord });
        for (const job of required)
          if (getLeagueTransaction(db, job.reference)?.status === 'completed')
            transitionLeagueJob(db, job.reference, 'COMPLETED', { result: { reference: job.reference } });
        const ids = new Set(
          findings.filter((f) => f.resourceKey.startsWith('member:')).map((f) => f.resourceKey.slice(7)),
        );
        for (const job of required) {
          const transaction = getLeagueTransaction(db, job.reference);
          const payload = transaction?.payload as { plan?: { playerIds?: string[] } } | undefined;
          for (const id of payload?.plan?.playerIds ?? []) ids.add(id);
        }
        // A known sheet block can be rechecked through any cached identity in it.
        const cached = listVerifiedLeagueMemberIds(db, guildId);
        for (const entry of cached) {
          const state = getVerifiedLeagueMember(db, guildId, entry)!;
          if (
            findings.some(
              (f) =>
                f.resourceKey.startsWith('sheet:') &&
                [...state.rosters, ...state.names].some(
                  (row) =>
                    f.resourceKey.includes(`${row.division} ${row.franchise} `) ||
                    f.resourceKey.includes(`${row.division} public free-agent`),
                ),
            )
          )
            ids.add(entry);
        }
        if (ids.size && !findings.some((f) => f.resourceKey === 'connection')) for (const id of ids) await targeted(id);
        else await audit('scheduled', true);
        // Release the running key before scheduling the next 2-minute pass.
        scheduleDirtyLeagueCheck(db, worker);
      },
      audit: async (job) => isLeagueOffSeason(db, guildId) ? refresh() : audit((job.payload as { trigger: 'startup' | 'scheduled' }).trigger),
      heartbeat: async (job) => refreshLeagueOpsPanel({ db, guildId, cards, now: new Date(), repost: true, repostQueuedAt: job.createdAt }),
    },
    async (job) => {
      // Season steps re-check every approved cell and role, so an accepted one resumes safely (ADR 0004).
      if (job.type === 'season') { transitionLeagueJob(db, job.reference, 'QUEUED'); return; }
      if (job.type === 'account-replacement') { await accountReplacement.recover(job); return; }
      const transaction = getLeagueTransaction(db, job.reference);
      const repair = getLeagueAuditRepair(db, job.reference);
      if (transaction?.status === 'completed' || repair?.status === 'completed') {
        transitionLeagueJob(db, job.reference, 'COMPLETED');
        return;
      }
      if (repair?.status === 'applying')
        markLeagueAuditRepairReconciliationRequired(db, repair.reference,
          'Repair was interrupted during an external write. Review and explicitly reconcile the recorded operation; do not replay it.');
      // Recovery inspects fresh sources, but convergence alone cannot prove an
      // interrupted external write's approved history/notice was committed.
      try {
        await sheets.load(await discord.getMembers(), freeAgentRoleId);
      } catch (error) {
        console.error('Fresh league recovery check unavailable:', error);
      }
      // Audit repairs persist their record before the first external write.
      // An APPLYING repair without that record is still pre-write intent.
      if (!transaction && !repair && (['LOADING', 'VALIDATING'].includes(job.status)
        || (job.type === 'repair' && job.status === 'APPLYING')))
        transitionLeagueJob(db, job.reference, 'QUEUED');
      else
        transitionLeagueJob(db, job.reference, 'RECONCILIATION_REQUIRED', {
          error: 'Interrupted external mutation. Check the transaction/repair reference before retrying.',
        });
    },
  );
  worker.stop();
  registerLeagueJobWorker(operationScope, worker);
  const stopHeartbeat = startLeaguePanelHeartbeat(db, worker);
  return {
    worker,
    accountReplacement,
    stop: () => {
      stopHeartbeat();
      worker.stop();
    },
  };
}
