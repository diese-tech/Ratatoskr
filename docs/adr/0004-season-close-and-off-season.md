# ADR 0004: Season Close and Off-Season Mode

- **Status:** Requested by the owner; accepted when the owner merges it
- **Recorded:** 2026-12-26
- **Scope:** Season close, the saved off-season state, and the season turnover jobs. Roster transaction semantics are unchanged (see ADR 0001).

## Context

At the end of a season staff need to stop roster checks and player changes, archive the season, clear the Admin roster sheet for the next season, and remove team and division roles. Until now this was manual work, and the bot kept checking rosters that had no meaning between seasons. Player history also needs a season marker so staff can tell which seasons a player was part of.

## Decision

1. **The off-season is an explicit saved state.** Rat does not infer it from missing roles or empty sheets. `/season close` records it, and `/season start` clears it. `/season status` shows the saved state.
2. **Closing changes no external data.** `/season close` archives the season record, disconnects Rat from the rosters, pauses roster checks, `/transaction` and League tools, and clears roster problems from that season on League Status. It does not edit any sheet, role or channel. It refuses while a player change is unfinished or may be partly done. An interrupted player transaction has no automatic recovery, so an admin may state with `checked:true` that it was checked by hand; its record is kept, the statement is saved with who made it, and the change no longer counts as unfinished work in later seasons. Running work or recoverable repairs and account swaps still block. Closing resolves open roster tickets, so their old staff alerts are cleaned up.
3. **Sheet reset and role removal are separate approved jobs.** `/season clear-rosters` and `/season remove-roles` each show a private preview and run only when repeated with `confirm:true`. Both run as jobs on the existing durable worker, and either can run first or be skipped.
4. **The jobs are convergent.** The approved plan is saved first. Every cell or role is then either in its before state or its after state. If the live data is in neither state, the job stops for staff review. Because of this, an accepted season job may resume automatically after a restart, unlike roster transactions. Roster transactions still never replay ([ADR 0001](0001-authoritative-league-roster-mutations.md) is unchanged).
5. **Archive before clearing.** The Admin sheet reset copies Current Rosters to a season tab (for example `S1 Rosters`) and verifies the copy before anything is cleared. Name history, transaction history and self-drop suspensions are kept. The public roster sheet is never changed.
6. **Season tags.** Player Name History gets a `Seasons` column (column L). The first close tags every existing player with the season being closed. Later closes tag players on a team or in Free Agency, plus anyone with a recorded transaction that season.
7. **Role removal is narrow.** Only the approved team and division role IDs are removed, including Niflheim. The Free Agent role is removed only when explicitly requested. Removal uses one complete member snapshot through the shared coordinator (`readLeagueMembers`, [ADR 0001 shared member reads](0001-shared-league-member-reads.md)), then targeted member reads before each change. No new member-list cache or whole-guild fetch is added.
8. **The connected public sheet is stored by Rat.** `/season start` stores the public roster sheet it checks. The stored value overrides the `YSL_PUBLIC_SPREADSHEET_ID` environment value for roster checks.
9. **A new season needs a new public sheet.** `/season start` refuses the last season's public sheet. Running it with the season just closed and its old sheet is the undo path for an accidental close, but only while `clear-rosters` has not run.

## Consequences

- Staff can stop a season without touching Discord or sheets, then finish the turnover in any order.
- Partial runs after a restart are finished from live data. Staff check `/season status` and do not resend the command while a job runs.
- Known limits: after an account swap mid-season, earlier season tags stay on the old account's row. The maintenance scripts (Draft Picks seeding, division import) read the sheet ID from the Railway settings, so `YSL_PUBLIC_SPREADSHEET_ID` must be updated before they are used for a new season.

## Related records

- [Season turnover staff guide](../operations/season-turnover.md)
- [Authoritative mutations and durable acceptance](0001-authoritative-league-roster-mutations.md)
- [Shared league member reads](0001-shared-league-member-reads.md)
- [Draft Picks setup](../operations/draft-picks.md)
- [Backup policy and accepted operational risk](0003-backup-policy-and-accepted-operational-risk.md)
