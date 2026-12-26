import {
  ChannelType,
  EmbedBuilder,
  RESTJSONErrorCodes,
  PermissionFlagsBits,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
} from 'discord.js';
import { isLayeredDivision, LeagueMutationValidationError, type DiscordLeagueMember, type DiscordRoleChange, type DiscordNicknameChange, type LeagueMutationPlan, type LeagueSnapshot } from '../domain/leagueOperations.js';
import type { AccountReplacementMember, AccountReplacementRoleChange } from '../domain/leagueAccountReplacement.js';
import { managedRoleIds, type LeagueAnnouncement, type LeagueDiscordPort, type LeagueRoleState } from './leagueTransactions.js';
import { readLeagueMembers, type LeagueMemberReadOptions, type MemberReadClock } from './leagueMemberReads.js';

export class DiscordRoleReconciliationRequiredError extends Error {
  readonly reconciliationRequired = true;
}

async function fetchFreshMember(guild: Guild, discordId: string): Promise<GuildMember> {
  return guild.members.fetch({ user: discordId, force: true });
}

function roleSnapshot(member: GuildMember): DiscordLeagueMember {
  return { discordId: member.id, displayName: member.displayName, nickname: member.nickname, roleIds: [...member.roles.cache.keys()] };
}

function assertLayeredRoleState(member: GuildMember, expected: LeagueRoleState): void {
  const layered = expected.layered;
  if (!layered) return;
  const teamRoles = layered.configuredTeamRoleIds.filter((roleId) => member.roles.cache.has(roleId));
  const teamMatches = layered.expectedTeamRoleId ? teamRoles.length === 1 && teamRoles[0] === layered.expectedTeamRoleId : teamRoles.length === 0;
  if (!teamMatches || member.roles.cache.has(layered.divisionRoleId) !== Boolean(layered.expectedTeamRoleId))
    throw new Error(`Discord member ${member.id} complete league role state changed before the transaction finished.`);
}

function assertMemberRoleState(member: GuildMember, expected: LeagueRoleState): void {
  assertLayeredRoleState(member, expected);
  if (expected.observedManagedRoleIds) {
    const managed = new Set([...expected.configuredTeamRoleIds, ...expected.configuredDivisionRoleIds, expected.freeAgentRoleId]);
    const actual = [...member.roles.cache.keys()].filter(id => managed.has(id)).sort();
    if (JSON.stringify(actual) !== JSON.stringify([...expected.observedManagedRoleIds].sort()))
      throw new LeagueMutationValidationError('This player’s managed roles changed. Review a fresh preview.');
    return;
  }
  const assignedTeamRoles = expected.configuredTeamRoleIds.filter((roleId) => member.roles.cache.has(roleId));
  const teamRolesMatch = expected.expectedTeamRoleId
    ? assignedTeamRoles.length === 1 && assignedTeamRoles[0] === expected.expectedTeamRoleId
    : assignedTeamRoles.length === 0;
  const assignedDivisionRoles = expected.configuredDivisionRoleIds.filter((roleId) => member.roles.cache.has(roleId));
  const divisionRolesMatch = assignedDivisionRoles.length === 1 && assignedDivisionRoles[0] === expected.divisionRoleId;
  const freeAgentMatches = member.roles.cache.has(expected.freeAgentRoleId) === expected.expectsFreeAgent;
  if (!teamRolesMatch || !divisionRolesMatch || !freeAgentMatches) {
    throw new Error(`Discord member ${member.id} complete league role state changed before the transaction finished.`);
  }
}

export class DiscordLeagueGateway implements LeagueDiscordPort {

  constructor(
    private readonly guild: Guild,
    private readonly transactionsChannelId: string,
    private readonly memberReadOptions: MemberReadClock = {},
    private readonly staffChannel?: () => Promise<GuildTextBasedChannel>,
  ) {}

  async notifyStaff(content: string): Promise<void> {
    if (!this.staffChannel) return;
    await (await this.staffChannel()).send({ content, allowedMentions: { parse: [] } });
  }

  private async transactionsChannel() {
    const channel = await this.guild.channels.fetch(this.transactionsChannelId);
    if (!channel || channel.type !== ChannelType.GuildText || channel.guild.id !== this.guild.id) {
      throw new Error('The configured transactions channel is unavailable.');
    }
    return channel;
  }

  async getMember(discordId: string): Promise<DiscordLeagueMember | null> {
    try { return roleSnapshot(await fetchFreshMember(this.guild, discordId)); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === RESTJSONErrorCodes.UnknownMember) return null;
      throw error;
    }
  }

  async getAccountReplacementMembers(): Promise<AccountReplacementMember[]> {
    // Mutation proof never falls back to the complete-member presentation cache.
    return readLeagueMembers(this.guild, {}, this.memberReadOptions);
  }

  async getAccountReplacementMember(discordId: string): Promise<AccountReplacementMember | null> {
    try {
      const member = await fetchFreshMember(this.guild, discordId);
      return { ...roleSnapshot(member), guildId: member.guild.id, bot: member.user.bot };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === RESTJSONErrorCodes.UnknownMember) return null;
      throw error;
    }
  }

  async assertAccountReplacementRoleOwnership(changes: AccountReplacementRoleChange[]): Promise<void> {
    const roles = await this.guild.roles.fetch();
    const ids = new Set(changes.flatMap((change) => change.managedRoleIds));
    for (const id of ids) {
      const role = roles.get(id);
      if (!role || role.guild.id !== this.guild.id || role.id === this.guild.id || role.managed || !role.editable
        || [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles,
          PermissionFlagsBits.ManageChannels, PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers,
          PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageWebhooks,
          PermissionFlagsBits.ManageThreads, PermissionFlagsBits.ManageEvents, PermissionFlagsBits.ManageNicknames,
          PermissionFlagsBits.MuteMembers, PermissionFlagsBits.DeafenMembers, PermissionFlagsBits.MoveMembers,
          PermissionFlagsBits.ViewAuditLog, PermissionFlagsBits.ManageGuildExpressions].some((permission) => role.permissions.has(permission)))
        throw new LeagueMutationValidationError('A configured league role is missing, privileged, integration-owned or not editable by Ratatoskr. Review role ownership first.');
    }
    for (const change of changes) {
      if ([...change.before, ...change.after, ...change.add, ...change.remove].some((id) => !change.managedRoleIds.includes(id)))
        throw new LeagueMutationValidationError('Account replacement attempted an unmanaged Discord role change.');
    }
  }

  async assertSeasonRoleOwnership(roleIds: string[]): Promise<void> {
    // A role already deleted in Discord has nothing to remove, so it must not block the season close.
    const roles = await this.guild.roles.fetch();
    const existing = roleIds.filter((id) => roles.has(id));
    await this.assertAccountReplacementRoleOwnership([{ discordId: '', before: [], after: [], add: [], remove: [], managedRoleIds: existing }]);
  }

  /** Removes only; never adds. Call assertSeasonRoleOwnership first. */
  async removeSeasonRoles(discordId: string, roleIds: string[], beforeWrite: () => Promise<void>): Promise<'removed' | 'already-clear' | 'left-server'> {
    const code = (error: unknown) => error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    let refused = false;
    try {
      const member = await fetchFreshMember(this.guild, discordId);
      const held = roleIds.filter((id) => member.roles.cache.has(id));
      if (member.user.bot || !held.length) return 'already-clear';
      // The approving admin leaving must not be read as this player having left.
      try { await beforeWrite(); } catch (error) { refused = true; throw error; }
      const deleted = new Set<string>();
      // Singular removals only: see reconcileAccountReplacementRoles.
      for (const roleId of held) {
        try { await member.roles.remove(roleId, 'Ratatoskr approved season close'); }
        catch (error) {
          if (code(error) !== RESTJSONErrorCodes.UnknownRole) throw error;
          deleted.add(roleId);
        }
      }
      const verified = await fetchFreshMember(this.guild, discordId);
      if (held.some((id) => !deleted.has(id) && verified.roles.cache.has(id)))
        throw new Error(`Discord member ${discordId} still has season roles after removal.`);
      return 'removed';
    } catch (error) {
      if (!refused && code(error) === RESTJSONErrorCodes.UnknownMember) return 'left-server';
      throw error;
    }
  }

  async reconcileAccountReplacementRoles(change: AccountReplacementRoleChange): Promise<void> {
    await this.assertAccountReplacementRoleOwnership([change]);
    const member = await fetchFreshMember(this.guild, change.discordId);
    const managed = (value: GuildMember) => [...value.roles.cache.keys()].filter((id) => change.managedRoleIds.includes(id)).sort();
    if (member.guild.id !== this.guild.id || member.user.bot || JSON.stringify(managed(member)) !== JSON.stringify(change.before))
      throw new LeagueMutationValidationError('The account replacement member or managed roles changed before writing.');
    try {
      // Singular endpoints are idempotent deltas. Array operations PATCH a
      // cached whole role set and can restore removals before gateway events arrive.
      for (const roleId of change.remove) await member.roles.remove(roleId, 'Ratatoskr approved account replacement');
      for (const roleId of change.add) await member.roles.add(roleId, 'Ratatoskr approved account replacement');
      if (JSON.stringify(managed(await fetchFreshMember(this.guild, change.discordId))) !== JSON.stringify(change.after))
        throw new Error('Managed account replacement roles did not converge.');
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(`Account replacement role write may be partial: ${String(error)}`);
    }
  }

  async validateOneWayTradeRoles(plan: LeagueMutationPlan): Promise<void> {
    const change = plan.discordRoleChanges[0]!;
    await this.guild.members.fetchMe({ force: true });
    const member = await fetchFreshMember(this.guild, change.discordId);
    if (member.user.bot || !member.manageable || !member.roles.cache.has(change.remove[0]!) || member.roles.cache.has(change.add[0]!))
      throw new LeagueMutationValidationError('The player’s team roles or Rat’s permissions changed. Check Discord and preview again.');
    await this.assertAccountReplacementRoleOwnership([{
      ...change, before: change.remove, after: change.add, managedRoleIds: [...change.remove, ...change.add],
    }]);
  }

  async validateReinstatementRoles(plan: LeagueMutationPlan, snapshot: LeagueSnapshot): Promise<void> {
    const member = await this.getAccountReplacementMember(plan.playerIds[0]!);
    if (!member || member.bot) throw new LeagueMutationValidationError('The returning player must be a current human member of this server. Ask them to rejoin, then preview again.');
    const change = plan.discordRoleChanges[0]!;
    const before = plan.reinstatement!.beforeManagedRoleIds;
    // A restored Niflheim membership adds its team and division role too (#200).
    const layeredIds = plan.teams.slice(1).flatMap(t => [t.teamRoleId, t.divisionRoleId]);
    const after = [plan.teams[0]!.teamRoleId, plan.teams[0]!.divisionRoleId, ...layeredIds].sort();
    const managedRoleIds = [...new Set([snapshot.freeAgentRoleId, ...snapshot.teams.filter(t => t.active && !isLayeredDivision(t.division)).flatMap(t => [t.teamRoleId, t.divisionRoleId])])];
    if (JSON.stringify(member.roleIds.filter(id => managedRoleIds.includes(id)).sort()) !== JSON.stringify(before)
      || member.roleIds.some(id => layeredIds.includes(id)))
      throw new LeagueMutationValidationError('The returning player’s roles changed. Review a fresh preview.');
    await this.assertAccountReplacementRoleOwnership([{ ...change, before, after, managedRoleIds: [...managedRoleIds, ...layeredIds] }]);
  }

  async getMembers(options: LeagueMemberReadOptions = {}): Promise<DiscordLeagueMember[]> {
    return (await readLeagueMembers(this.guild, options, this.memberReadOptions))
      .map(({ guildId: _guildId, bot: _bot, ...member }) => member);
  }

  async validateMemberAbsent(discordId: string, presentRemedy: 'drop' | 'self-drop' = 'drop'): Promise<void> {
    try {
      await fetchFreshMember(this.guild, discordId);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === RESTJSONErrorCodes.UnknownMember) return;
      throw new Error(`Ratatoskr could not confirm that ${discordId} has left the YSL server.`);
    }
    const nextStep = presentRemedy === 'self-drop'
      ? 'Run `/transaction self-drop` again so Ratatoskr can remove their live team role and record the suspension.'
      : 'Use `/transaction drop` to move them into free agency.';
    throw new LeagueMutationValidationError(`That player is back in the YSL server. ${nextStep}`);
  }

  async validateRoleState(discordId: string, expected: LeagueRoleState): Promise<void> {
    assertMemberRoleState(await fetchFreshMember(this.guild, discordId), expected);
  }

  async validateDisplayName(discordId: string, expectedDisplayName: string): Promise<void> {
    let member: GuildMember;
    try { member = await fetchFreshMember(this.guild, discordId); }
    catch {
      throw new LeagueMutationValidationError(
        'Ratatoskr could not recheck that player’s current Discord display name. No changes were made; try again.',
      );
    }
    if (member.displayName.trim() !== expectedDisplayName.trim()) {
      throw new LeagueMutationValidationError(
        'That player’s Discord display name changed after the operation was loaded. Review the newest value; no changes were made.',
      );
    }
  }

  private async nicknameMember(change: DiscordNicknameChange, willWrite = change.before !== change.after): Promise<GuildMember> {
    await this.guild.roles.fetch();
    const bot = await this.guild.members.fetchMe({ force: true });
    const member = await fetchFreshMember(this.guild, change.discordId);
    if (member.user.bot || (willWrite && (!member.manageable || !bot.permissions.has(PermissionFlagsBits.ManageNicknames))))
      throw new LeagueMutationValidationError('Ratatoskr cannot change this player’s nickname. Check its Manage Nicknames permission and role hierarchy.');
    if (member.nickname !== change.before || member.displayName !== change.beforeDisplayName)
      throw new LeagueMutationValidationError('This player’s Discord nickname or display name changed. Review a fresh preview.');
    return member;
  }

  async validateNicknameChange(change: DiscordNicknameChange): Promise<void> {
    await this.nicknameMember(change);
  }

  async verifyNicknameChange(change: DiscordNicknameChange): Promise<void> {
    const member = await fetchFreshMember(this.guild, change.discordId);
    if (member.nickname !== change.after || member.displayName !== change.after)
      throw new Error('The Discord nickname does not match the approved rename.');
  }

  async applyNicknameChange(change: DiscordNicknameChange): Promise<void> {
    const member = await this.nicknameMember(change);
    if (change.before === change.after) return;
    try {
      await member.setNickname(change.after, 'Ratatoskr approved league rename');
      await this.verifyNicknameChange(change);
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(`Discord nickname write may be partial: ${String(error)}`);
    }
  }

  async rollbackNicknameChange(change: DiscordNicknameChange): Promise<void> {
    const member = await this.nicknameMember({ ...change, before: change.after, beforeDisplayName: change.after }, change.before !== change.after);
    if (change.before !== change.after) {
      await member.setNickname(change.before, 'Ratatoskr rename rollback');
    }
    const restored = await fetchFreshMember(this.guild, change.discordId);
    if (restored.nickname !== change.before || restored.displayName !== change.beforeDisplayName)
      throw new Error('The original Discord nickname/display name did not converge after rollback.');
  }

  async applyRoleChange(change: DiscordRoleChange, before: LeagueRoleState, after: LeagueRoleState): Promise<void> {
    const member = await fetchFreshMember(this.guild, change.discordId);
    try {
      assertMemberRoleState(member, before);
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(
        `Discord roles changed before Ratatoskr updated ${change.discordId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      if (before.observedManagedRoleIds) {
        for (const role of change.remove) await member.roles.remove(role, 'Ratatoskr approved league transaction');
        for (const role of change.add) await member.roles.add(role, 'Ratatoskr approved league transaction');
      } else {
        if (change.remove.length) await member.roles.remove(change.remove, 'Ratatoskr approved league transaction');
        if (change.add.length) await member.roles.add(change.add, 'Ratatoskr approved league transaction');
      }
      const verified = await fetchFreshMember(this.guild, change.discordId);
      assertMemberRoleState(verified, after);
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(
        `Discord role mutation may be partial for ${change.discordId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async reconcileManagedRoles(
    change: DiscordRoleChange,
    expected: LeagueRoleState,
    observedManagedRoleIds: string[],
  ): Promise<void> {
    const member = await fetchFreshMember(this.guild, change.discordId);
    const managed = managedRoleIds(expected);
    const currentManagedRoleIds = [...member.roles.cache.keys()]
      .filter((roleId) => managed.has(roleId))
      .sort();
    if (JSON.stringify(currentManagedRoleIds) !== JSON.stringify([...observedManagedRoleIds].sort())) {
      throw new LeagueMutationValidationError(
        'This player’s managed Discord roles changed after the audit was loaded. Review the newest audit card; no roles were changed.',
      );
    }
    try {
      if (change.remove.length) await member.roles.remove(change.remove, 'Ratatoskr approved roster audit repair');
      if (change.add.length) await member.roles.add(change.add, 'Ratatoskr approved roster audit repair');
      assertMemberRoleState(await fetchFreshMember(this.guild, change.discordId), expected);
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(
        `Discord role repair may be partial for ${change.discordId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async rollbackRoleChange(change: DiscordRoleChange, expected: LeagueRoleState, applied: LeagueRoleState): Promise<void> {
    const member = await fetchFreshMember(this.guild, change.discordId);
    try {
      assertMemberRoleState(member, applied);
    } catch (error) {
      throw new DiscordRoleReconciliationRequiredError(
        `Discord roles changed before Ratatoskr could roll back ${change.discordId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (expected.observedManagedRoleIds) {
      for (const role of change.add) await member.roles.remove(role, 'Ratatoskr transaction rollback');
      for (const role of change.remove) await member.roles.add(role, 'Ratatoskr transaction rollback');
    } else {
      if (change.add.length) await member.roles.remove(change.add, 'Ratatoskr transaction rollback');
      if (change.remove.length) await member.roles.add(change.remove, 'Ratatoskr transaction rollback');
    }
    const verified = await fetchFreshMember(this.guild, change.discordId);
    try {
      assertMemberRoleState(verified, expected);
    } catch {
      throw new DiscordRoleReconciliationRequiredError(`Discord rollback did not converge for ${change.discordId}.`);
    }
  }

  async findAnnouncement(reference: string): Promise<string | undefined> {
    const channel = await this.transactionsChannel();
    let before: string | undefined;
    while (true) {
      const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const match = messages.find((message) => message.author.id === this.guild.client.user?.id
        && String(message.nonce ?? '') === reference);
      if (match) return match.id;
      if (messages.size < 100) return undefined;
      const oldest = messages.last();
      if (!oldest || oldest.id === before) return undefined;
      before = oldest.id;
    }
  }

  async announce(announcement: LeagueAnnouncement, reference: string): Promise<string> {
    const channel = await this.transactionsChannel();
    const message = await channel.send({
      content: announcement.content,
      embeds: [new EmbedBuilder().setTitle(announcement.title).setDescription(announcement.description).setFooter({ text: announcement.footer })],
      allowedMentions: { parse: [], roles: announcement.allowedRoleIds },
      nonce: reference,
      enforceNonce: true,
    });
    return message.id;
  }
}
