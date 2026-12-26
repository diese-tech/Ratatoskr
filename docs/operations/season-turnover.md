# Season turnover: staff guide

Use this checklist when a season ends and the next one starts. Admin (Allfather or Aesir) runs the Season commands. Each command first shows a private preview. Nothing changes until you run the same command again with `confirm:true`.

Steps 2 and 3 can be done in either order, or skipped. Step 4 is needed for a new season.

## Checklist

1. **Close the season.**
   - Run `/season close number:<season number>`. Read the preview.
   - Run the same command with `confirm:true`.
   - Rat stops checking rosters. League Status no longer shows roster problems from that season. `/transaction` and League tools are paused.
   - Rat will not close while a player change is unfinished or may be only partly done. Finish or check it first (see League Status). If a player change was interrupted and Rat cannot finish it, Rat lists it and gives you a command with `checked:true`. Use it only after checking that player's roles and both sheets yourself.
   - Nothing in Discord or on the sheets changes at this step.

2. **Clear the Admin rosters (optional, but usual).**
   - Run `/season clear-rosters`. Read the preview.
   - Run the same command with `confirm:true`.
   - Rat copies Current Rosters to a new tab named like `S1 Rosters`. It then adds the season (S1, S2 and so on) to the Seasons column in Player Name History for that season's players.
   - Current Rosters is emptied, and Captain, Player and Free Agent are set to Inactive.
   - Name history, transaction history and self-drop suspensions are kept.
   - The public roster sheet is not changed.

3. **Remove team and division roles (optional, but usual).**
   - Run `/season remove-roles free_agents:false`. Read the preview.
   - Run the same command with `confirm:true`. This removes every team and division role, including Niflheim.
   - To also remove the Free Agent role, use `free_agents:true` instead.
   - Only those roles are touched. For a full league this takes several minutes.
   - You can remove roles by hand instead, if you prefer.

4. **Build the new season.**
   - Run `/season create number:<new season number>` to set up the channels.
   - Make a new public roster sheet. Share it with the bot's Google account as **Editor**.
   - Fill in Current Rosters for the new season.
   - Check the Player Name History statuses.
   - Give the new players their team and division roles.
   - Draft Picks for the new season follow the [Draft Picks guide](draft-picks.md).

5. **Start the new season.**
   - Run `/season start number:<new season number> public_sheet:<link to the new public sheet>`. Read the preview, then run it again with `confirm:true`.
   - Rat checks the new sheets against Discord. It lists any problems and any suspended players on a roster.
   - Confirming reconnects roster checks and player changes.
   - You can start with problems listed. They then show on League Status for you to fix.
   - A new season cannot use last season's public sheet.

6. **Check the result.**
   - Run `/season status`. It shows whether the off-season is on, and whether steps 2 and 3 are done.
   - Before using the Draft Picks or division scripts for the new season, update `YSL_PUBLIC_SPREADSHEET_ID` in the Railway settings to the new public sheet.

## Good to know

- **Undo an accidental close:** run `/season start` with the season just closed and its old public sheet, with `confirm:true`. This works only if `clear-rosters` has not been run.
- **Player tags:** the first close tags every existing player with the season being closed. Later closes tag players who were on a team or in Free Agency, plus anyone with a recorded transaction that season.
- **Account swaps:** after an account swap in the middle of a season, earlier season tags stay on the old account's row.
- **Restarts:** if Rat restarts partway through, it checks the live data and does only what is left. Check `/season status` first. Do not send the command again while it is still running.

## If something goes wrong

- **Rat says a change is unfinished or partly done:** do not run the command again. Check the League Status message and the sheets and Discord roles for that player. Then follow the steps there. Use `/season status` to see where things stand.
- **A preview looks wrong:** do not confirm it. Check the sheet link, the season number and the roles that are listed. Then run the command again to get a fresh preview.
- **The Admin roster tab was cleared by mistake:** tell the Allfather or Aesir team straight away. Do not clear or copy anything by hand. The season tab named `S<number> Rosters` holds the copy.
- **Roles were removed by mistake:** add them back by hand. The bot owner can look up which roles each member had, because Rat saved that list with the approval.
- **Rat says a season tab already exists and differs:** an earlier attempt left that copy behind. Rename the tab to keep it, then run `/season clear-rosters` again.
- **Rat restarted during a step:** wait for it to finish, then check `/season status`. Do not run the step again unless the status says it is not done.
- **Anything else:** note the time and the season number, then ask the bot owner. Include the command you ran. Do not try a fix by hand while Rat is still running a step.

See also: [Season close and off-season decision](../adr/0004-season-close-and-off-season.md) and [Command reference](command-reference.md).
