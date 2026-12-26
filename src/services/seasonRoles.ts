import { LeagueMutationValidationError, type DiscordLeagueMember, type LeagueTeam } from '../domain/leagueOperations.js';
import type { SeasonRolePlan } from '../domain/seasonPlans.js';

export function buildSeasonRolePlan(input: {
  teams: LeagueTeam[]; members: DiscordLeagueMember[]; freeAgentRoleId: string; includeFreeAgents: boolean;
}): SeasonRolePlan {
  // Inactive teams count too: their players can still hold the roles.
  const ids = new Set(input.teams.flatMap((team) => [team.teamRoleId, team.divisionRoleId]));
  // Refused even when Free Agent stays, because it would be removed without staff choosing that.
  if (ids.has(input.freeAgentRoleId))
    throw new LeagueMutationValidationError('The Free Agent role is also set up as a team or division role. No roles were changed. Fix League Teams first.');
  if (input.includeFreeAgents) ids.add(input.freeAgentRoleId);
  const roleIds = [...ids].sort();
  const members = input.members
    .map(({ discordId, displayName, roleIds: held }) => ({ discordId, displayName, roleIds: roleIds.filter((id) => held.includes(id)) }))
    .filter((member) => member.roleIds.length)
    .sort((a, b) => a.discordId.localeCompare(b.discordId));
  return { roleIds, includesFreeAgents: input.includeFreeAgents, members };
}

export type SeasonRolePort = {
  assertSeasonRoleOwnership(roleIds: string[]): Promise<void>;
  /** Calls beforeWrite after its fresh member check and before removing anything. */
  removeSeasonRoles(discordId: string, roleIds: string[], beforeWrite: () => Promise<void>): Promise<'removed' | 'already-clear' | 'left-server'>;
};

/** Safe to run again from the start: members already clear cost one read and no write. */
export async function runSeasonRoleRemoval(input: {
  plan: SeasonRolePlan; discord: SeasonRolePort; authorize: () => Promise<void>;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ removed: number; alreadyClear: number; leftServer: number; failed: Array<{ discordId: string; displayName: string }> }> {
  const { plan, discord, authorize, onProgress } = input;
  await authorize();
  await discord.assertSeasonRoleOwnership(plan.roleIds);
  // Access is checked again after the first member read, right before the first write (AGENTS.md).
  let authorized = false;
  let denied: { error: unknown } | undefined;
  const beforeWrite = async () => {
    if (authorized) return;
    try { await authorize(); }
    catch (error) { denied = { error }; throw error; }
    authorized = true;
  };
  const result = { removed: 0, alreadyClear: 0, leftServer: 0, failed: [] as Array<{ discordId: string; displayName: string }> };
  const total = plan.members.length;
  let failuresInRow = 0;
  for (const [index, { discordId, displayName, roleIds }] of plan.members.entries()) {
    try {
      // Only roles this approval lists, whatever the saved member entry says.
      const outcome = await discord.removeSeasonRoles(discordId, roleIds.filter((id) => plan.roleIds.includes(id)), beforeWrite);
      result[outcome === 'removed' ? 'removed' : outcome === 'already-clear' ? 'alreadyClear' : 'leftServer'] += 1;
      failuresInRow = 0;
    } catch (error) {
      if (denied) throw denied.error; // not a problem with this member
      console.error(`Season role removal failed for Discord member ${discordId}:`, error);
      result.failed.push({ discordId, displayName });
      if (++failuresInRow >= 5) throw error;
    }
    const done = index + 1;
    if (done % 25 === 0 || done === total) onProgress?.(done, total);
  }
  if (!total) onProgress?.(0, 0);
  return result;
}
