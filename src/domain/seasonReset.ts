import { LeagueMutationValidationError } from './leagueOperations.js';
import { SEASON_TAG_COLUMN, seasonTag, type SeasonCell, type SeasonResetPlan } from './seasonPlans.js';

export const CURRENT_NAME_STATUS = 'Current Discord Name';
export const ACTIVE_STATUSES = new Set(['Captain', 'Player', 'Free Agent']);

const text = (cell: SeasonCell | undefined): string => String(cell ?? '').trim();

function refuse(message: string): never {
  throw new LeagueMutationValidationError(`${message} Nothing was changed.`);
}

function addTag(current: string, tag: string, sheetRow: number, earlier: string[] = []): string {
  const tags = [current, ...earlier].flatMap((list) => list ? list.split(',').map((part) => part.trim()) : []);
  if (tags.some((part) => !/^S\d+$/.test(part)))
    refuse(`Column L in Player Name History row ${sheetRow} must be a list such as "S1, S2". Please correct that cell and try again.`);
  if (!tag || (tags.includes(tag) && !earlier.length)) return current;
  return [...new Set([...tags, tag])].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).join(', ');
}

export function buildSeasonResetPlan(input: {
  seasonNumber: number;
  startedAt: string | null;
  /** 'Current Rosters'!A5:J, header row first. */
  rosters: SeasonCell[][];
  /** 'Player Name History'!A5:L, header row first. */
  names: SeasonCell[][];
  /** 'Transaction History'!A6:M. */
  history: SeasonCell[][];
}): SeasonResetPlan {
  const tag = seasonTag(input.seasonNumber);
  const header = text(input.names[0]?.[11]);
  if (header && header !== SEASON_TAG_COLUMN)
    refuse(`Cell L5 in Player Name History must be empty or say "${SEASON_TAG_COLUMN}".`);
  if (!header && input.names.slice(1).some((row) => text(row[11])))
    refuse('Column L in Player Name History already holds information but cell L5 is empty.');

  const rosterRows = input.rosters.slice(1).flatMap((row, index) => {
    const before = Array.from({ length: 10 }, (_, column) => row[column] ?? '');
    return before.some((cell) => text(cell)) ? [{ sheetRow: index + 6, before }] : [];
  });

  const rostered = new Set(rosterRows.map((row) => text(row.before[4])).filter(Boolean));
  const since = input.startedAt === null ? null
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(input.startedAt));
  const played = new Set(since === null ? [] : input.history
    .filter((row) => /^\d{4}-\d{2}-\d{2}/.test(text(row[2])) && text(row[2]).slice(0, 10) >= since)
    .map((row) => text(row[6])).filter(Boolean));

  // A name change adds a row, so a player's earlier seasons can sit on an older row.
  const earlierById = new Map<string, string[]>();
  for (const row of input.names.slice(1))
    if (text(row[0]) && text(row[11])) earlierById.set(text(row[0]), [...(earlierById.get(text(row[0])) ?? []), text(row[11])]);

  const seen = new Set<string>();
  const nameRows: SeasonResetPlan['nameRows'] = [];
  const otherCurrentRows: SeasonResetPlan['otherCurrentRows'] = [];
  let stampedPlayers = 0;
  for (const [index, row] of input.names.slice(1).entries()) {
    const sheetRow = index + 6;
    const seasonsBefore = text(row[11]);
    addTag(seasonsBefore, '', sheetRow); // every filled cell must be a valid list
    if (text(row[3]) !== CURRENT_NAME_STATUS) continue;
    const discordId = text(row[0]);
    if (discordId) {
      if (seen.has(discordId))
        refuse(`Discord ID ${discordId} has more than one "Current Discord Name" row in Player Name History (row ${sheetRow}).`);
      seen.add(discordId);
    }
    const statusBefore: [string, string] = [text(row[5]), text(row[6])];
    const active = ACTIVE_STATUSES.has(statusBefore[1]);
    // Same values a departure writes. Every other status, including suspensions, stays.
    const statusAfter: [string, string] = active ? ['', 'Inactive'] : statusBefore;
    const inSeason = since === null || active || rostered.has(discordId) || played.has(discordId);
    const seasonsAfter = inSeason ? addTag(seasonsBefore, tag, sheetRow, earlierById.get(discordId)) : seasonsBefore;
    if (inSeason) stampedPlayers += 1;
    if (active || seasonsAfter !== seasonsBefore)
      nameRows.push({ sheetRow, discordId, statusBefore, statusAfter, seasonsBefore, seasonsAfter });
    else otherCurrentRows.push({ sheetRow, discordId });
  }
  return { seasonNumber: input.seasonNumber, archiveTab: `${tag} Rosters`, rosterRows, nameRows, otherCurrentRows, stampedPlayers };
}
