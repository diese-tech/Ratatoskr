# ADR 0001: Authoritative league roster mutations

Status: Accepted

## Context

YSL administrators currently repeat an approved roster move in several places: a Discord transaction notice, player roles, the private roster workbook, and the public season roster. Those copies can drift, and Discord and Google Sheets cannot participate in one database transaction.

The YSL-owned workbook remains the public presentation surface. The private **YSL League Operations — Admin** workbook supplies human-readable team-role configuration, current player names, current rosters, and transaction history. Discord role IDs remain the stable player/team identity.

## Decision

Ratatoskr owns the execution of approved `/transaction trade`, `/transaction drop`, `/transaction self-drop`, `/transaction pickup`, `/transaction rename`, and `/transaction departure` commands. The administrator command is authoritative; the sheets are outputs and audit records, not a second command surface.

`drop` moves a current Discord member into their division free-agent pool. `departure` resolves a rostered player who has already left Discord: it selects the player from Current Rosters by stable Discord ID, removes the active private/public roster assignment, marks the player `Inactive`, preserves identity and name history, and performs no Discord role or free-agent mutation. The selected absence is the only full-audit exception; unrelated drift still fails closed.

`self-drop` is a disciplinary roster exit, not a Free Agent move. Its player picker reads Current Rosters by stable Discord ID, so staff can select a player who already left the server. It removes the active team assignment, removes the team role when the player is still present, records `Suspended - Self-Drop (Current + Next Season)` in Player Name History, and uses that explicit transaction language as the staff eligibility trigger. If the player is absent, Ratatoskr confirms that absence immediately before writing and uses the stored league name in the announcement. There is no Discord suspension role. Player Name History displays the semantic status with guarded red conditional formatting and a human-readable legend; the color is never the authoritative record.

Drop, self-drop, and departure may include one same-division Free Agent replacement. The exit and pickup share one preview fingerprint, durable transaction reference, role/sheet mutation, history append, and public notice. The vacated Current Rosters row and public team slot are reused, while the Free Agent list changes according to the exit type. The domain and transaction services remain independent of Discord component or Fluxcord session state so a later Fluxcord surface can reuse the same behavior.

Before every confirmed mutation, Ratatoskr compares all configured player team roles in Discord with Current Rosters, canonical names, visible public team blocks, and division free-agent lists. The result is recorded in SQLite for that America/New_York league day. Every transaction also revalidates the exact managed sheet values immediately before mutation.

The private preview is durable and scoped to the server, administrator, and exact command selections. Confirmation rebuilds the plan inside the serialized transaction lock and compares it with the saved preview fingerprint. A changed plan is not executed; the saved preview and private response are replaced with the current plan for a new review.

Manual sheet changes are never silently normalized. Ratatoskr updates only the roster rows and public cells owned by the approved transaction. If a manual entry makes the managed sources disagree, the command makes no changes and opens a durable, deduplicated reconciliation ticket. The ticket is delivered to the private staff-ops channel and remains retryable across restarts until delivery is confirmed. Staff reconcile the named Discord and sheet surfaces manually; the next clean full audit resolves the open ticket.

Ratatoskr also runs that full comparison after startup and every day at 6:00 AM in `America/New_York`. Scheduled audits are read-only and do not create a second synchronization authority. Drift is shown as one unpinged rolling staff-ops card: Ratatoskr posts and durably records the fresh card before deleting the previous card. Failed delivery retains the prior card; failed cleanup is retried without posting another duplicate. A clean audit removes the outstanding card and resolves its durable state. Scheduling is timezone-based so the run remains at 6:00 AM through daylight-saving changes.

The rolling card is a compact dashboard. Its **Review issues** control opens a private, one-item-at-a-time queue for league administrators. A supported repair requires an issue-specific choice and a second explicit confirmation. Confirmation reloads Discord and both workbooks, requires the exact reviewed finding to still exist, and changes only the affected managed roles, roster row, name row, or public roster block. The repair attempt and administrator are recorded durably before any write. A changed finding is rejected without writing; any possibly partial repair opens the existing staff reconciliation path. Ratatoskr then reruns the full audit and replaces or clears the rolling card. This admin-confirmed repair surface does not make the scheduled audit itself an automatic synchronization authority.

For an active rostered player or Free Agent, the current Discord display name is the authoritative current name. Name findings show the Discord value, Current Rosters value, and Player Name History value with those source labels. Staff are not asked to choose between internal sheet concepts: the confirmed repair updates the managed sheets and matching public roster to the current Discord name while retaining prior names in Player Name History. `/transaction rename` accepts only that current Discord display name and exempts the selected player's expected name drift during its full audit. Another player's Discord display name differing from their agreeing records does not block any transaction (owner decision, 2026-12-26: display names are often temporary); it stays listed as a roster problem and the roster is not reported clean. Name drift on a player the transaction moves, and records that disagree with each other, still block. Discord is fetched again immediately before an audit repair writes. No name is changed without the administrator preview and confirmation.

The mutation lifecycle is durable:

1. Validate authorization, the saved preview, and current Discord/sheet state.
2. Confirm the current plan still matches the reviewed preview, then record transaction intent in SQLite.
3. Change only division-suffixed player team roles and the Free Agent role. Plain franchise roles are never part of a roster mutation.
4. Update the private and public sheets only when their audited before-values still match.
5. Verify the resulting managed sheet values.
6. Post the human-facing transaction notice.
7. Append the private transaction-history rows and mark the transaction complete.

Safe preflight failures repair Discord changes and close the attempt as failed. Once a sheet write may have occurred, Ratatoskr does not guess or blindly roll Discord backward; it records `reconciliation_required`. Completed sheet mutations whose announcement/history is interrupted remain `announcement_pending` and retry on startup. Transaction History uses the stable reference to avoid duplicate rows.

## Presentation

Trade notices use the locked public structure:

> **Word Travels the Branches**
>
> Ratatoskr carries news of an agreement between [Team 1] and [Team 2].
>
> [player1] leaves [Team 1] to join [Team 2].  
> [player2] leaves [Team 2] to join [Team 1].
>
> Posted by [admin]

The message content pings the two configured team roles and also lists present players' user mentions, unpinged (`allowedMentions` names only the roles), so Discord delivers their user data and clients can render the embed mentions. Player references in the card read `**League Name** (@mention)` so a name is visible even where a client shows a raw ID. The public card contains no emoji, database reference, raw audit detail, or service-account information.

Departure notices use the stored league name because the departed player is no longer a selectable Discord member:

> **Word Travels the Branches**
>
> Ratatoskr carries word from [Team].
>
> **[League Name]** leaves [Team] and the YSL server.
>
> Posted by [admin]

The message content pings the configured team role.

Combined exit/replacement notices keep the same title, lead, footer, and single team-role ping. Their transaction line is explicit:

> [Team] drops [outgoing player] into free agency and picks up [replacement].

> [outgoing player] self-drops from [Team]. [Team] picks up [replacement] in their place.

> **[departed league name]** leaves [Team] and the YSL server. [Team] picks up [replacement] in their place.

A standalone self-drop uses the same self-drop sentence without the replacement sentence. Existing standalone drop and departure wording remains unchanged.

## Consequences

- Staff get one previewed command instead of several manual edits.
- Unexpected manual edits stop automation instead of being overwritten.
- Every confirmed mutation detects broad drift; command preflight protects the exact transaction from later drift.
- Startup and daily audits surface drift before staff need the next transaction while keeping only one authoritative audit card in staff-ops.
- The first release intentionally rejects cross-division moves and leaves captain/staff role changes manual.
- Production rollout requires the Google service-account secret, both workbook IDs, the Free Agent role ID, and the transactions channel ID.

## Amendment: durable league operations (#146)

The guild fail-fast gate and exception-only rolling card are superseded by a durable SQLite intent queue and persistent League Ops status panel. One canonical worker per guild serializes transactions, explicitly confirmed repairs, targeted verification, and deep audits. Database claims prevent another worker instance from starting canonical work for the same guild while a job is active. A separate presentation lane edits/reposts the panel without holding canonical work.

Each preview delivery receives a durable approval reference. Repeated equivalent active approvals and confirmations alias one job; completed approval keys are retained to prevent stale clicks from mutating twice. Execution rechecks administrator access, reloads sources, rebuilds the approved intent, and compares its fingerprint. Changed plans block for a refreshed preview. Existing transaction/repair records continue to govern rollback, ambiguous writes, public notices, and history recovery. Job recovery cannot blindly replay an interrupted external mutation.

Verified per-Discord-ID observations are drift detectors, never mutation authority. Member events coalesce targeted checks; resource findings are replaced in place and aggregated across independent identities. Known dirty resources retry every two minutes until fresh checks converge. Full startup and 6 AM New York audits remain. Hourly panel repost is presentation only, persists its payload/reference, confirms the new authoritative card before cleanup, and recovers ambiguous delivery by nonce or footer reference. The panel remains present when healthy.

Resource-scoped mutation parallelism, a technical Discord channel, and generalized/external queue infrastructure remain deferred. People Directory/History work remains owned by #128.

## Amendment: routine staff access and bot-driven player rename

The owner separates structural `ADMIN` access (Allfather/Aesir) from routine `OPERATIONS` access (Allfather/Aesir/Valkyrie). Transactions, private player-issue reconciliation and Scout game controls use the latter. Server/division/season management and Scout configuration remain structural administration; role names alone grant neither policy. No broad native Discord permissions are added to Valkyrie.

An explicitly confirmed player rename may set the Discord server nickname and sync the official league name. The canonical transaction persists the raw original nickname and display-name proof before writing, checks bot permission/hierarchy and current state, preserves aliases and team/captain ownership, and verifies the nickname after the guarded workbook mutation. Only proven unwritten Sheets failures permit a guarded nickname rollback. Ambiguous or interrupted writes remain reconciliation-required and cannot be replayed automatically. Existing Discord-name-only audit repair plans retain their existing behavior.

## Amendment: continuing-player account replacement (#154)

A confirmed Discord account replacement is a League Ops reconciliation capability, separate from roster transactions and from slash-command naming. The domain/service plans an old-ID → new-ID linkage for the same continuing player; the later private Fluxcord UI owns presentation and explicit confirmation only.

The existing roster sheet row, team/division/franchise and captain/player status are preserved. The old authoritative current-name row is retired as `Previous / Alternate`; previous aliases and historical transaction IDs remain intact, and exactly one authoritative current-name row is established for the new ID. Current Discord display-name authority remains in force and any public-name change is reviewed explicitly. Only owned roster/name cells and an actually changed public cell are written with fresh before-value guards.

Migration 34 records the approving administrator, old/new linkage, reviewed before/after fingerprints, planned changes, durable external-write phases and verification/reconciliation evidence before mutation. The existing per-guild SQLite worker serializes this operation with transactions and repairs. Duplicate confirmations retain one job; competing identities, stale approvals, conflicting active records and role configuration fail closed. Unresolved replacement writes block subsequent canonical mutations until fresh, explicitly approved reconciliation. Restart recovery never replays an ambiguous external write.

Managed Discord role adjustments are limited to explicitly configured team/division/Free Agent roles. Captain roster status is distinct from Discord access permissions: unmapped or privileged access requires manual review and is never cloned or stripped by the replacement. Draft Picks identity joins retain pick/move continuity, including a current-ID-bound historical account projection for seeding/backfill; account replacement creates no departure/pickup/move or historical transaction rewrite. Missing draft tracking is recorded as skipped verification, not fabricated data.

Distinct Discord account observations and the broader People Directory/History remain under #128. This operation's durable linkage supplies attribution without introducing a general people system. Original blocked repair jobs are attached as evidence and cannot be silently dismissed by subsequent clean-audit cleanup. Deployment and one real reconciliation require the separate human production gate described in the operations documentation.

## Amendment: preview lifetime and durable acceptance (2026-11-13)

Status: Accepted by the owner for documentation only. This amendment is authoritative over the earlier Decision's universal preview-durability wording and the sentence "Each preview delivery receives a durable approval reference" in the durable league operations amendment. Those passages remain as historical context. No runtime change is authorized by this amendment.

- An unconfirmed preview never authorizes mutation. It may be temporary or persisted according to its workflow; existing persisted transaction and reinstatement previews retain their current behavior and validity rules.
- Every confirmable preview binds the guild, actor, exact intent, reviewed fingerprint and approval identity. Confirmation must validate that binding and the workflow's expiry, replacement, cancellation and acknowledgement requirements.
- Accepted approval becomes durable through canonical job creation or durable aliasing before external mutation is eligible. Acceptance is the successful durable commit, not delivery of a Discord acknowledgement. Repeated submission of the same accepted approval resolves to the same job; existing equivalent-active-work deduplication remains intact.
- Expiry, restart, refresh, cancellation or a new UI session cannot renew or erase an accepted approval. A new session is a new read-only review, not permission to repeat saved work. Temporary previews fail closed after session loss; persisted previews do not restore expired or cancelled approval controls.
- Neither persisted nor temporary previews bypass fresh execution validation. Lost or ambiguous acknowledgement delivery never authorizes automatic resubmission with a new approval identity. Inspect the durable action instead of assuming the missing reply means no work was accepted.

The [shared member-read ADR's validation-timing amendment](0001-shared-league-member-reads.md#amendment-confirmation-and-execution-validation-2026-11-13) governs confirmation versus worker proof. Canonical serialization, retained approval keys, stale-state rejection, and partial-write compensation/reconciliation are unchanged. This records the required contract; it does not certify that every existing execution path already enforces it.
