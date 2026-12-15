import { redactOperationalText } from './redactOperationalText.js';
import { EventKind, action, container, flow, input, modal, policy, row, screen, text, view,
  type ActionEvent, type DeepReadonly, type ScreenKit } from 'fluxcord';
import { LeagueJobBlockedError } from './leagueJobWorker.js';
import { logMemberReadDeferral, memberReadDeferralMessage } from './leagueMemberReadMessages.js';
import { LeagueMutationValidationError } from '../domain/leagueOperations.js';
import { leagueOpsText, type LeagueOpsIssue, type LeagueOpsOperation, type LeagueOpsReviewService,
  leagueOpsRepairAction, type LeagueOpsExitKind, type LeagueOpsSnapshot, type ReviewAccountReplacementPreview, type ReviewTransactionPreview, type ReviewRepairPreview, type ReviewRecoveryPreview } from './leagueOpsReview.js';
import { LeagueAuditRepairNoWriteError } from './leagueAuditResolution.js';
import { draftPickVerificationText } from './draftPickTracking.js';
import { leagueFindingBody, leagueFindingTitle } from './leagueAuditPresentation.js';
import { leagueActionLabel, leagueStatusLabel, savedLeagueErrorMessage, leagueValidationMessage, leagueRepairNoWriteMessage, leagueEasternTime, leagueFixLabel, leagueFixExplanation } from './leaguePresentation.js';

export type LeagueOpsPanelData = { snapshot: LeagueOpsSnapshot; page: number; selectedIssue?: LeagueOpsIssue;
  selectedOperation?: LeagueOpsOperation; replacement?: ReviewAccountReplacementPreview; transaction?: ReviewTransactionPreview;
  repair?: ReviewRepairPreview;
  recovery?: ReviewRecoveryPreview;
  samePlayerConfirmed?: boolean; busy: boolean; notice: string; queued?: string;
  /** The review the latest approval popup showed. Fluxcord keeps only the newest popup live, so this binds it. */
  approvalShown?: string };
const PAGE_SIZE = 5;
const NOTHING_YET = 'Nothing changes until you press Confirm.';
/** Each panel sends one fix; after that its change buttons stay off on purpose (#206 rule 7). */
export function leagueOpsLockedText(reference: string): string {
  return `You already sent a fix from this panel (${reference}). It’s saved; check Saved actions for the result, and don’t send it again.
To fix another problem, press Review problems on the League Status card.`;
}
const statusLines = (data: DeepReadonly<LeagueOpsPanelData>, fallback = NOTHING_YET) =>
  [...(data.queued ? [text(leagueOpsLockedText(data.queued))] : []), text(data.notice || (data.queued ? 'Closing this panel does not cancel accepted work.' : fallback))];
export function leagueCheckDetailPages(details: readonly string[]): string[] {
  const pages: string[] = [];
  let remaining = redactOperationalText(details.join('\n\n')) || 'No check details available yet.';
  while (remaining.length) {
    let length = Math.min(1400, remaining.length);
    // Keep Unicode pairs together while bounding escaped Discord text.
    if (length < remaining.length && /[\uD800-\uDBFF]/.test(remaining[length - 1]!)) length--;
    pages.push(remaining.slice(0, length));
    remaining = remaining.slice(length);
  }
  return pages;
}
const clearedPreview = { replacement: undefined, transaction: undefined, repair: undefined, recovery: undefined, samePlayerConfirmed: undefined, approvalShown: undefined };
/** Identity of the exact review on screen; every preview gets a fresh one. */
const reviewIdentity = (data: DeepReadonly<LeagueOpsPanelData>) => data.recovery?.approvalReference ?? data.replacement?.approvalReference
  ?? data.repair?.approvalReference ?? data.transaction?.approval;
/** Shown whenever an operator leaves a review without approving it, so a dropped preview is never silent (#219). */
export const LEAGUE_OPS_NOT_SAVED = 'Your change was not saved. Nothing was changed. Open the problem again when you’re ready to review it.';
const hasPreview = (data: DeepReadonly<LeagueOpsPanelData>) => !data.queued && !!(data.replacement || data.transaction || data.repair || data.recovery);
/** Leaves any review: clears the unapproved preview and says so, instead of resetting the notice silently. */
const leaveReview = (data: LeagueOpsPanelData) => { const dropped = hasPreview(data); Object.assign(data, clearedPreview); data.notice = dropped ? LEAGUE_OPS_NOT_SAVED : ''; };
const approvalLabel = (data: DeepReadonly<LeagueOpsPanelData>) => data.recovery ? 'Close checked action' : data.replacement ? 'Change Discord account' : data.repair ? leagueFixLabel(data.repair.action) : 'Approve player change';
export function leagueOpsPreviewText(data: DeepReadonly<Pick<LeagueOpsPanelData, 'replacement' | 'transaction' | 'repair' | 'recovery'>>): string {
  const replacement = data.replacement;
  if (replacement) {
    const p = replacement.plan;
    return [`Move ${p.rosterBefore.player} to their new Discord account.`, `Old account: ${p.oldDiscordId}; new account: ${p.newDiscordId}.`, `Roster name: ${p.rosterBefore.player} → ${p.rosterAfter.player}`,
      `Keep their team and position: ${p.rosterAfter.franchise}, ${p.rosterAfter.division}, ${p.rosterAfter.rosterStatus}.`,
      ...(p.layeredAfter ? [`Keep their ${p.layeredAfter.division} team too: ${p.layeredAfter.franchise}, ${p.layeredAfter.rosterStatus}.`] : []),
      'Keep the old account and names in history. Add one current name for the new account. Past transactions keep their original account IDs.',
      `Name History row ${p.oldNameAfter.sheetRow}: ${p.oldNameBefore.currentLeagueName} / ${p.oldNameBefore.knownName} → Previous / Alternate.`,
      `New current name in row ${p.newName.sheetRow}: ${p.newName.currentLeagueName}; preserve ${p.preservedHistory.nameRows.length} past-name rows.`,
      `Public name: ${p.publicChanges.length ? p.publicChanges.map(c => `${c.from} → ${c.to}`).join('; ') : 'unchanged and checked'}.`,
      ...p.roles.map(r => `Account ${r.discordId}: roles to add ${r.add.map(id => replacement.roleLabels?.[id] ?? id).join(', ') || 'none'}; remove ${r.remove.map(id => replacement.roleLabels?.[id] ?? id).join(', ') || 'none'}.`),
      ...p.manualReview, `Draft Picks: ${draftPickVerificationText(replacement.draftVerification)}.`,
      `Earlier saved fixes: ${replacement.preservedJobReferences.join(', ') || 'none linked'}.`].join('\n');
  }
  if (data.recovery) return `Close the checked action: ${data.recovery.reference}\n${data.recovery.description}\nCheck the saved names and history first. This closes the unfinished action after checking today’s records. It does not run the old change again or say the old attempt succeeded.`;
  if (data.repair) return [leagueFindingTitle(data.repair.finding), '', 'What will change:', ...data.repair.description.split('\n').map(line => `- ${line}`), '',
    'Rat checks everything again when you confirm. Nothing has changed yet.'].join('\n');
  const plan = data.transaction?.plan;
  const roleName = (id: string) => plan?.teams.find(team => team.teamRoleId === id)?.teamRole
    ?? plan?.teams.find(team => team.divisionRoleId === id)?.division ?? 'Free Agent';
  return plan ? [`${leagueActionLabel(plan.kind)}: ${plan.players.join(' / ')}`, ...plan.publicChanges.map(c => `${c.division} / ${c.group}: ${c.from || 'empty'} → ${c.to || 'empty'}`),
    ...(data.transaction!.exit ? [plan.kind === 'self-drop' ? 'Mark the player suspended for this season and next season. They do not become a Free Agent.' : 'Mark the player inactive. They do not become a Free Agent.', 'End all listed memberships. Preserve identity, name history and original draft attribution.', ...(plan.players[1] ? [`Replacement: ${plan.players[1]} joins ${plan.teams[0]!.franchise} (${plan.teams[0]!.division}).`] : []), ...plan.discordRoleChanges.map(change => `Discord roles for ${plan.players[plan.playerIds.indexOf(change.discordId)]}: add ${change.add.map(roleName).join(', ') || 'none'}; remove ${change.remove.map(roleName).join(', ') || 'none'}.`), plan.announce === false ? 'Record one approved transaction in history. No public announcement will be posted.' : 'Record one approved transaction and its public notice/history.'] : [`Earlier action needing review: ${data.transaction!.originalReference}.`, 'This shows a new preview. Rat will not run the earlier action again.'])].join('\n') : 'No approved preview is available.';
}
export function createLeagueOpsFlow(service: LeagueOpsReviewService, ended: (id: string) => void = () => {}) {
  const run = (event: ActionEvent<LeagueOpsPanelData>, work: () => Promise<Partial<LeagueOpsPanelData>>, readOnly = false, loading = 'Checking the latest league records…') => {
    if (event.session.data.busy || (event.session.data.queued && !readOnly)) return;
    event.mutate(data => { data.busy = true; data.notice = loading; });
    event.launch(async job => {
      try { const changes = await work(); job.mutate(data => { Object.assign(data, changes); }); }
      catch (error) {
        // Before a job exists every step here is read-only, so a member-read deferral changed nothing.
        const deferral = event.session.data.queued ? undefined
          : memberReadDeferralMessage(error, { unchanged: 'Nothing has changed.', retry: 'Press the same button again' });
        if (deferral) logMemberReadDeferral(service.guildId, 'league-ops-panel', error);
        else if (!(error instanceof LeagueMutationValidationError || error instanceof LeagueAuditRepairNoWriteError || error instanceof LeagueJobBlockedError))
          console.error('League tools panel step failed', { guildId: service.guildId, error: error instanceof Error ? `${error.name}: ${redactOperationalText(error.message)}` : 'unknown' });
        const message = deferral ?? (error instanceof LeagueMutationValidationError ? leagueValidationMessage(error.message)
          : error instanceof LeagueAuditRepairNoWriteError ? leagueRepairNoWriteMessage(error.message)
          : error instanceof LeagueJobBlockedError ? savedLeagueErrorMessage(error.message)
          : 'Rat couldn’t finish this step. Press Review problems on the League Status card to start again. If you already confirmed a fix, check Saved actions instead of sending it again.');
        job.mutate(data => { data.notice = leagueOpsText(message); });
      } finally { job.mutate(data => { data.busy = false; }); }
    });
  };
  const refresh = action<LeagueOpsPanelData>()(async event => {
    if (event.session.data.busy) return;
    const previousIssue = event.session.data.selectedIssue;
    const previousOperation = event.session.data.selectedOperation;
    const hadPreview = !!(event.session.data.replacement || event.session.data.transaction || event.session.data.repair || event.session.data.recovery);

    // Fluxcord 0.2.2 keeps modal nonces on ordinary redraws and same-screen go.
    // Two navigation transitions invalidate pending modals without a new session.
    const activeScreen = event.session.screen;
    const previewScreen = activeScreen === 'preview';
    const screen = previewScreen
      ? event.session.data.replacement || event.session.data.repair || event.session.data.transaction?.exit ? 'issue' : 'operation'
      : activeScreen;
    event.mutate(data => { Object.assign(data, clearedPreview); data.busy = true; data.notice = 'Reloading saved status…'; });
    event.ui.go(screen === 'issues' ? 'operations' : 'issues');
    event.ui.go(screen);
    // Saved reads stay in this interaction so navigation uses their reconciled result.
    try {
      const snapshot = await service.snapshot(event.actorId);
      const selectedIssue = previousIssue ? snapshot.issues.find(issue => issue.key === previousIssue.key
        && issue.finding === previousIssue.finding && issue.oldDiscordId === previousIssue.oldDiscordId
        && issue.requiresManualReview === previousIssue.requiresManualReview) : undefined;
      let selectedOperation: LeagueOpsOperation | undefined;
      if (previousOperation) {
        try { selectedOperation = await service.operationDetail(event.actorId, previousOperation.reference, true); }
        catch (error) { if (!(error instanceof LeagueMutationValidationError)) throw error; }
      }
      event.mutate(data => { Object.assign(data, { snapshot, selectedIssue, selectedOperation,
        notice: 'Saved status reloaded. No new Discord or Sheets check was run.'
          + (previousIssue && !selectedIssue ? ' This problem changed or is no longer listed. Choose a problem again.' : '')
          + (previousOperation && !selectedOperation ? ' This saved action is no longer available.' : '')
          + (event.session.data.queued ? ' Accepted work is unchanged. Check Saved actions for its result.'
            : hadPreview ? ' The unconfirmed preview was cleared. Request a new preview before approving.' : '') }); });
      const destination = screen === 'issue' && !selectedIssue ? 'issues'
        : screen === 'operation' && !selectedOperation ? 'operations' : screen;
      event.ui.go(destination);
    } catch {
      event.mutate(data => { data.selectedIssue = undefined; data.selectedOperation = undefined;
        data.notice = 'Saved status could not be loaded. Unconfirmed previews were cleared. Accepted work is unchanged; check Saved actions.'; });
      event.ui.go(screen === 'issue' ? 'issues' : screen === 'operation' ? 'operations' : screen);
    } finally { event.mutate(data => { data.busy = false; }); }
  });

  const findOperation = action<LeagueOpsPanelData>()(async event => {
    if (event.session.data.busy) return;
    if (event.kind !== EventKind.ModalSubmit) {
      await event.ui.showModal(modal({ title: 'Find a saved action' },
        input({ id: 'reference', label: 'Reference shown on the saved action', required: true, maxLength: 64 })));
      return;
    }
    const reference = String(event.inputs?.reference ?? '').trim();
    event.ui.go('operation');
    run(event, async () => ({ selectedOperation: await service.operationDetail(event.actorId, reference), notice: 'Latest saved action loaded.' }), true);
  });
  const replacement = action<LeagueOpsPanelData>()(async event => {
    if (event.session.data.busy || event.session.data.replacement || event.session.data.transaction) return;
    const issue = event.session.data.selectedIssue;
    if (!issue?.oldDiscordId || issue.noAccountChange) return;
    if (event.kind !== EventKind.ModalSubmit) {
      await event.ui.showModal(modal({ title: 'Player changed Discord account' },
        input({ id: 'old', label: 'Old rostered Discord ID', value: issue.oldDiscordId, required: true, minLength: 16, maxLength: 20 }),
        input({ id: 'new', label: 'Replacement Discord ID', required: true, minLength: 16, maxLength: 20 }),
        input({ id: 'attestation', label: 'Type SAME PLAYER after verifying ownership', required: true, maxLength: 20 })));
      return;
    }
    const oldId = String(event.inputs?.old ?? '').trim();
    const newId = String(event.inputs?.new ?? '').trim();
    if (oldId !== issue.oldDiscordId || !/^\d{16,20}$/.test(newId) || String(event.inputs?.attestation).trim() !== 'SAME PLAYER') {
      event.mutate(data => { data.notice = 'Verify both exact IDs and type SAME PLAYER. No changes were made.'; });
      return;
    }
    event.ui.go('preview');
    run(event, async () => {
      const preview = await service.previewReplacement(event.actorId, issue.key, oldId, newId);
      return { ...clearedPreview, replacement: preview, samePlayerConfirmed: true,
        notice: 'Review the account change. Check any captain or staff roles listed below before confirming.' };
    });
  });
  const exitPreview = (kind: 'departure' | 'self-drop') => action<LeagueOpsPanelData>()(async event => {
    if (event.session.data.busy || event.session.data.queued) return;
    const issue = event.session.data.selectedIssue;
    if (!issue?.oldDiscordId) return;
    // No popup here: the only popup on this path is the approval itself (#219).
    event.ui.go('preview');
    run(event, async () => ({ ...clearedPreview, transaction: await service.previewExit(event.actorId, issue, kind),
      notice: 'Review every change below. Nothing has changed yet.' }));
  });
  // Optional replacement for a departure or self-drop. It only redraws the review; it never saves.
  const exitReplacement = action<LeagueOpsPanelData>()(async event => {
    const { busy, queued, transaction, selectedIssue: issue } = event.session.data;
    if (busy || queued || !transaction?.exit || !issue?.oldDiscordId) return;
    const [kind, , current] = JSON.parse(transaction.selections) as [LeagueOpsExitKind, string, string | null];
    if (event.kind !== EventKind.ModalSubmit) {
      await event.ui.showModal(modal({ title: 'Replacement player' },
        text('This only updates the review. Nothing is saved until you approve the change. Leave it blank for no replacement.'),
        input({ id: 'replacement', label: 'Replacement Discord ID (optional)', required: false, maxLength: 20, ...(current ? { value: current } : {}) })));
      return;
    }
    const replacementId = String(event.inputs?.replacement ?? '').trim();
    run(event, async () => ({ ...clearedPreview, transaction: await service.previewExit(event.actorId, issue, kind, replacementId || undefined, true),
      notice: `${replacementId ? 'Replacement added' : 'No replacement'}. Review every change below. Nothing has changed yet.` }));
  });
  // Season-end departures: switch the same review between announced and not announced. Never saves.
  const toggleAnnouncement = action<LeagueOpsPanelData>()(event => {
    const { busy, queued, transaction, selectedIssue: issue } = event.session.data;
    if (busy || queued || !transaction?.exit || !issue?.oldDiscordId) return;
    const [kind, , replacementId] = JSON.parse(transaction.selections) as [LeagueOpsExitKind, string, string | null];
    if (kind === 'self-drop') return;
    const quiet = kind === 'departure';
    run(event, async () => ({ ...clearedPreview, transaction: await service.previewExit(event.actorId, issue, quiet ? 'departure-quiet' : 'departure', replacementId ?? undefined, true),
      notice: quiet ? 'No announcement: this departure will be recorded without a public post. Nothing has changed yet.'
        : 'This departure will be announced publicly. Nothing has changed yet.' }));
  });
  const departure = exitPreview('departure');
  const selfDrop = exitPreview('self-drop');
  const repreview = action<LeagueOpsPanelData>()(event => {
    const operation = event.session.data.selectedOperation;
    if (!operation?.canRepreview || event.session.data.replacement || event.session.data.transaction) return;
    event.ui.go('preview');
    run(event, async () => {
      const preview = await service.previewTransaction(event.actorId, operation.reference);
      return { ...clearedPreview, transaction: preview, notice: 'Review these player changes. No changes were made.' };
    });
  });
  const repairPreview = action<LeagueOpsPanelData>()(event => {
    const issue = event.session.data.selectedIssue;
    if (!issue || event.session.data.replacement || event.session.data.transaction || event.session.data.repair) return;
    event.ui.go('preview');
    run(event, async () => ({ ...clearedPreview, repair: await service.previewRepair(event.actorId, issue.key), notice: `Check the changes below. ${NOTHING_YET}` }));
  });
  const recoveryPreview = action<LeagueOpsPanelData>()(event => {
    const operation = event.session.data.selectedOperation;
    if (!operation?.canRecover || event.session.data.recovery) return;
    event.ui.go('preview');
    run(event, async () => ({ ...clearedPreview, recovery: await service.previewRecovery(event.actorId, operation.reference), notice: 'Check that Discord and the sheets agree, then review the saved history before closing this action.' }));
  });
  const confirm = action<LeagueOpsPanelData>()(async event => {
    const data = event.session.data;
    if (data.busy || data.queued || [data.replacement, data.transaction, data.repair, data.recovery].filter(Boolean).length !== 1) return;
    if (event.kind !== EventKind.ModalSubmit) {
      if (data.recovery && !data.recovery.canConfirm) return;
      event.session.data.approvalShown = reviewIdentity(data);
      await event.ui.showModal(modal({ title: data.recovery ? 'Close checked action' : data.replacement ? 'Save account replacement' : data.repair ? leagueFixLabel(data.repair.action) : 'Save this player change' },
        text(leagueOpsPreviewText(data).slice(0, 2000)),
        input({ id: 'confirm', label: data.recovery ? 'Type HISTORY REVIEWED after checking history' : 'Type CONFIRM to approve this exact preview', required: true, maxLength: 20 })));
      return;
    }
    // The review can be redrawn in place (replacement, announcement) while a popup stays open: approve only what it showed.
    if (!data.approvalShown || data.approvalShown !== reviewIdentity(data)) {
      event.mutate(d => { d.notice = `The review changed after that popup opened, so nothing was saved. Check the changes below, then press ${approvalLabel(d)} again.`; });
      return;
    }
    if (String(event.inputs?.confirm).trim() !== (data.recovery ? 'HISTORY REVIEWED' : 'CONFIRM')) {
      event.mutate(d => { d.notice = `Your change was not saved. Nothing was changed. To save it, press ${approvalLabel(d)} and type ${data.recovery ? 'HISTORY REVIEWED after checking the preserved history' : 'CONFIRM'}.`; });
      return;
    }
    const reviewedReplacement = data.replacement;
    const reviewedTransaction = data.transaction;
    const reviewedRepair = data.repair;
    const reviewedRecovery = data.recovery;
    const samePlayerConfirmed = data.samePlayerConfirmed === true;
    run(event, async () => {
      const job = reviewedRecovery ? await service.confirmRecovery(event.actorId, reviewedRecovery, true)
        : reviewedReplacement ? await service.confirmReplacement(event.actorId, reviewedReplacement, samePlayerConfirmed)
        : reviewedRepair ? await service.confirmRepair(event.actorId, reviewedRepair) : await service.confirmTransaction(event.actorId, reviewedTransaction!);
      return { queued: job.reference,
        notice: `Accepted: ${job.reference}. Status at acceptance: ${leagueStatusLabel(job.status)}. Acceptance does not mean execution has completed. Inspect the saved action or reload its status. Closing this panel does not cancel accepted work.` };
    });
  });
  const submittedAction = action<LeagueOpsPanelData>()(event => {
    const reference = event.session.data.queued;
    if (!reference || event.session.data.busy) return;
    event.ui.go('operation');
    run(event, async () => ({ selectedOperation: await service.operationDetail(event.actorId, reference, true),
      notice: 'Saved action loaded. Closing this panel does not cancel accepted work.' }), true);
  });
  const navigation = (kit: ScreenKit<LeagueOpsPanelData>) => row({},
    kit.Button({ label: 'Roster problems', secondary: true, onClick: event => { if (event.session.data.busy) return; event.mutate(d => { d.page = 0; leaveReview(d); }); event.ui.go('issues'); } }),
    kit.Button({ label: 'Saved actions', secondary: true, onClick: event => { if (event.session.data.busy) return; event.mutate(d => { d.page = 0; leaveReview(d); }); event.ui.go('operations'); } }),
    kit.Button({ label: 'Check details', secondary: true, onClick: event => { if (!event.session.data.busy) { event.mutate(d => { d.page = 0; if (hasPreview(d)) leaveReview(d); }); event.ui.go('checks'); } } }),
    kit.Button({ label: 'Reload saved status', secondary: true, onClick: refresh }),
    kit.Button({ label: 'Close panel', secondary: true, onClick: event => event.ui.exit() }));
  // Paging buttons appear only when there is somewhere to go, so none sit greyed out without a reason.
  const pager = (kit: ScreenKit<LeagueOpsPanelData>, page: number, total: number) => {
    const buttons = [
      ...(page > 0 ? [kit.Button({ label: 'Previous', secondary: true, onClick: e => e.mutate(d => { d.page = Math.max(0, d.page - 1); }) })] : []),
      ...((page + 1) * PAGE_SIZE < total ? [kit.Button({ label: 'Next', secondary: true, onClick: e => e.mutate(d => { d.page++; }) })] : []),
    ];
    return buttons.length ? [row({}, ...buttons)] : [];
  };
  const issueScreen = screen<LeagueOpsPanelData>()((data, kit) => {
    const page = Math.min(data.page, Math.max(0, Math.ceil(data.snapshot.issues.length / PAGE_SIZE) - 1));
    const issues = data.snapshot.issues.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const count = data.snapshot.issues.length;
    return view({}, container({ color: 0x2f6844 }, text({ title: 'League tools · Roster problems' },
      count ? `${count} roster problem${count === 1 ? '' : 's'}. Pick one to look at.` : 'No roster problems found. Nothing needs doing.'),
      ...(data.snapshot.draftNeedsAttention ? [text('Draft records need checking. Open Check details to see why and what to do.')] : []),
      text('For a new trade, drop or pickup, use /transaction. This panel fixes records that disagree and shows saved actions.'),
      ...issues.flatMap(issue => [text(leagueOpsText(leagueFindingTitle(issue.finding), 200)), row({}, kit.Button({ label: 'View problem', disabled: data.busy, onClick: event => {
        event.mutate(d => { d.selectedIssue = issue; d.notice = ''; }); event.ui.go('issue');
      } }))]),
      ...statusLines(data), ...pager(kit, page, count), navigation(kit)));
  });
  const operations = screen<LeagueOpsPanelData>()((data, kit) => {
    const page = Math.min(data.page, Math.max(0, Math.ceil(data.snapshot.operations.length / PAGE_SIZE) - 1));
    const items = data.snapshot.operations.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const count = data.snapshot.operations.length;
    return view({}, container({ color: 0x2f6844 }, text({ title: 'League tools · Saved actions' },
      count ? `${count} unfinished action${count === 1 ? '' : 's'}. Open one to see how it’s going.` : 'No unfinished actions. Nothing needs doing.'),
      ...items.flatMap(operation => [text(`${operation.reference} · ${leagueActionLabel(operation.type)} · ${leagueStatusLabel(operation.status)}`), row({}, kit.Button({ label: 'View action', disabled: data.busy, onClick: e => {
        e.mutate(d => { d.selectedOperation = { ...operation, targets: [...operation.targets], historyDetails: operation.historyDetails ? [...operation.historyDetails] : undefined, linkedReferences: operation.linkedReferences ? [...operation.linkedReferences] : undefined }; d.notice = ''; }); e.ui.go('operation');
      } }))]), ...statusLines(data), ...pager(kit, page, count),
      row({}, kit.Button({ label: 'Find by reference', disabled: data.busy, secondary: true, onClick: findOperation })), navigation(kit)));
  });
  // Moves to the next problem without changing anything.
  const skip = action<LeagueOpsPanelData>()(event => {
    if (event.session.data.busy) return;
    const issues = event.session.data.snapshot.issues;
    const index = issues.findIndex(item => item.key === event.session.data.selectedIssue?.key);
    const next = index >= 0 ? issues[index + 1] : undefined;
    event.mutate(d => {
      Object.assign(d, clearedPreview);
      if (next) { d.selectedIssue = { ...next }; d.notice = 'Skipped. Nothing was changed.'; }
      else { d.page = 0; d.notice = 'That was the last problem. Nothing was changed.'; }
    });
    if (!next) event.ui.go('issues');
  });
  const issue = screen<LeagueOpsPanelData>()((data, kit) => {
    const finding = data.selectedIssue?.finding;
    const fix = data.selectedIssue?.requiresManualReview ? undefined : leagueOpsRepairAction(finding ?? '');
    const departed = !!data.selectedIssue?.oldDiscordId;
    const accountChange = departed && !data.selectedIssue?.noAccountChange;
    return view({}, container({ color: 0x2f6844 },
      text({ title: leagueOpsText(finding ? leagueFindingTitle(finding) : 'League tools · Roster problem', 200) },
        leagueOpsText(finding ? leagueFindingBody(finding) : 'Choose a current roster problem.')),
      text(departed ? 'What happened?\n' + (accountChange ? '- Same player, new Discord account: press Player changed Discord account.\n' : '') + '- They left the league: press Player left the league.\n- They dropped themselves: press Player self-dropped.\nEach one shows you the changes before anything happens.'
        : leagueFixExplanation(fix)),
      ...(departed ? [row({}, ...(accountChange ? [kit.Button({ label: 'Player changed Discord account', disabled: !!data.queued, onClick: replacement })] : []),
        kit.Button({ label: 'Player left the league', disabled: !!data.queued, onClick: departure }),
        kit.Button({ label: 'Player self-dropped', disabled: !!data.queued, onClick: selfDrop }))] : []),
      ...(!departed && fix ? [row({}, kit.Button({ label: leagueFixLabel(fix), disabled: !!data.queued, onClick: repairPreview }))] : []),
      row({}, kit.Button({ label: 'Skip for now', secondary: true, disabled: data.busy, onClick: skip })),
      ...statusLines(data), navigation(kit)));
  });
  const operation = screen<LeagueOpsPanelData>()((data, kit) => {
    const op = data.selectedOperation;
    return view({}, container({ color: 0x2f6844 }, text({ title: 'League tools · Saved action' }, op ?
      [`Reference: ${op.reference}`, `Action: ${leagueActionLabel(op.action)}`, `Status: ${leagueStatusLabel(op.status)}`,
        `Requested: ${leagueEasternTime(op.createdAt)}; requested by: ${op.actor}`, `Affected players or teams: ${op.targets.join('; ') || 'See the saved problem'}`,
        ...(op.historyDetails ?? []), `What happened: ${savedLeagueErrorMessage(op.error)}`, `What to do: ${op.next}`].map(line => leagueOpsText(line, 1700)).join('\n') : 'Choose a saved action.'),
      ...(op?.linkedReferences ?? []).map(reference => row({}, kit.Button({ label: 'View linked action', secondary: true, disabled: data.busy, onClick: event => {
        run(event, async () => ({ selectedOperation: await service.operationDetail(event.actorId, reference), notice: 'Linked history loaded.' }), true);
      } }))),
      ...(op?.canRepreview || op?.canRecover ? [row({},
        ...(op.canRepreview ? [kit.Button({ label: 'Preview player change', disabled: !!data.queued, onClick: repreview })] : []),
        ...(op.canRecover ? [kit.Button({ label: 'Check unfinished changes', disabled: !!data.queued, secondary: true, onClick: recoveryPreview })] : []))] : []),
      ...statusLines(data), navigation(kit)));
  });
  const checks = screen<LeagueOpsPanelData>()((data, kit) => {
    const pages = leagueCheckDetailPages(data.snapshot.checkDetails ?? ['Reload saved status to load saved check details.']);
    const page = Math.min(data.page, pages.length - 1);
    const buttons = [
      ...(page > 0 ? [kit.Button({ label: 'Previous details', secondary: true, onClick: event => event.mutate(d => { d.page = Math.max(0, page - 1); }) })] : []),
      ...(page < pages.length - 1 ? [kit.Button({ label: 'Next details', secondary: true, onClick: event => event.mutate(d => { d.page = page + 1; }) })] : []),
    ];
    return view({}, container({ color: 0x2f6844 },
      text({ title: `League tools · Check details · ${page + 1} of ${pages.length}` }, 'Checks only read records. They never change the roster.'),
      text(leagueOpsText(pages[page]!, 3000)), text(data.notice || 'These are saved check results.'), ...(data.queued ? [text(leagueOpsLockedText(data.queued))] : []),
      ...(buttons.length ? [row({}, ...buttons)] : []), navigation(kit)));
  });
  const preview = screen<LeagueOpsPanelData>()((data, kit) => data.queued ? view({}, container({ color: 0x2f6844 },
    text({ title: 'League tools · Action accepted' }, data.notice || `Accepted saved action: ${data.queued}. Inspect it for the current status.`),
    text(leagueOpsLockedText(data.queued)), text('Closing this panel does not cancel accepted work. Use the main button on the latest League Status card for another independent review.'),
    row({}, kit.Button({ label: 'View submitted action', secondary: true, onClick: submittedAction })), navigation(kit))) : view({}, container({ color: 0x2f6844 },
    text({ title: 'League tools · Review changes' }, leagueOpsText(leagueOpsPreviewText(data), 3400)),
    ...statusLines(data, `${NOTHING_YET} The button below opens the final check.`),
    text(`Not saved yet. To save this change, press ${approvalLabel(data)} and type ${data.recovery ? 'HISTORY REVIEWED' : 'CONFIRM'} in the popup.`),
    ...(data.recovery && !data.recovery.canConfirm ? [text('Fix the problems listed above first. This action can be closed once Discord and our records agree.')] : []),
    row({}, kit.Button({ label: approvalLabel(data), disabled: data.busy || !!data.queued || (data.recovery && !data.recovery.canConfirm) || (!data.replacement && !data.transaction && !data.repair && !data.recovery), onClick: confirm }),
      ...(data.transaction?.exit ? [kit.Button({ label: 'Replacement player', secondary: true, disabled: data.busy, onClick: exitReplacement })] : []),
      ...(data.transaction?.exit && data.transaction.plan.kind === 'departure' ? [kit.Button({ label: data.transaction.plan.announce === false ? 'Announce it after all' : 'Don’t announce (season’s over)', secondary: true, disabled: data.busy, onClick: toggleAnnouncement })] : []),
      kit.Button({ label: 'Close without saving', secondary: true, onClick: e => e.ui.exit() })), navigation(kit))));
  return flow<LeagueOpsPanelData>('review', { screens: { issues: issueScreen, operations, issue, operation, preview, checks },
    first: 'issues', initialData: { snapshot: { issues: [], operations: [] }, page: 0, busy: false, notice: `Choose Roster problems or Saved actions. ${NOTHING_YET}` }, ttlMs: 10 * 60_000,
    parting: { note: 'Any change you didn’t approve was not saved, and nothing was changed. Use the main button on the latest League Status message in staff-ops to start a new review. Expired confirmations are not used again.' } },
    { policy: policy.all(policy.owner(), policy.privilege('OPERATIONS')), onSessionEnd: event => ended(event.sessionId) });
}
