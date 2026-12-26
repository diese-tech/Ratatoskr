// Shared shapes for closing a season. Plans are saved with the approval and
// re-checked against live data, so every step can be resumed without repeating work.
export type SeasonCell = string | number | boolean | null;

export type SeasonResetPlan = {
  seasonNumber: number;
  /** Copy of Current Rosters made before anything is cleared, e.g. "S1 Rosters". */
  archiveTab: string;
  /** Every populated Current Rosters row, columns A:J as read. */
  rosterRows: Array<{ sheetRow: number; before: SeasonCell[] }>;
  /** Player Name History rows that change. Status is columns F:G, seasons is column L. */
  nameRows: Array<{
    sheetRow: number;
    discordId: string;
    statusBefore: [string, string];
    statusAfter: [string, string];
    seasonsBefore: string;
    seasonsAfter: string;
  }>;
  /** Current-name rows this reset leaves alone. Any other current row means the sheet changed after the review. */
  otherCurrentRows: Array<{ sheetRow: number; discordId: string }>;
  /** Players given this season's tag. */
  stampedPlayers: number;
};

export type SeasonRolePlan = {
  /** The only roles this approval may remove. */
  roleIds: string[];
  includesFreeAgents: boolean;
  /** Exactly the approved roles each member held at preview; also the record for undoing by hand. */
  members: Array<{ discordId: string; displayName: string; roleIds: string[] }>;
};

export type SeasonStartPlan = {
  seasonNumber: number;
  publicSpreadsheetId: string;
  publicTitle: string;
  rosteredPlayers: number;
  freeAgents: number;
  /** Plain-English problems from the full roster check. Staff may start with these listed. */
  problems: string[];
  /** Rostered players whose records still show a self-drop suspension. */
  suspendedOnRoster: string[];
};

export type SeasonJobPayload = { actorUserId: string; approvalReference: string; seasonNumber: number } & (
  | { kind: 'clear-rosters'; plan: SeasonResetPlan }
  | { kind: 'remove-roles'; plan: SeasonRolePlan }
);

export const SEASON_TAG_COLUMN = 'Seasons';
export const seasonTag = (seasonNumber: number): string => `S${seasonNumber}`;
