import {
  ChannelType,
  MessageFlags,
  SlashCommandBuilder,
  type CategoryChannel,
  type ChatInputCommandInteraction,
  type TextChannel,
} from 'discord.js';
import {
  type Season,
} from '../db/index.js';
import { SeasonAlreadyActiveError, type SeasonWorkspaceStore } from '../storage/index.js';
import { requireAccess } from '../services/authorization.js';
import { handleSeasonTurnover, seasonTurnoverStatus, type SeasonTurnoverDeps } from './seasonTurnover.js';
import { STAFF_ROLES } from '../services/divisions.js';
import { classifyMatch, resolveChannelPermissionOverwrites, type CandidateResource } from '../services/serverBootstrap.js';
import { evaluateSeasonCreateEligibility, seasonChannelLogicalKey, SEASON_CHANNELS } from '../services/seasonBootstrap.js';

type SeasonResourceState = 'present' | 'missing' | 'stale' | 'misparented';
const seasonResourceLabel = (state: SeasonResourceState) => ({ present: 'Present', missing: 'Missing',
  stale: 'Missing or changed', misparented: 'In the wrong category' })[state];

function seasonCategoryState(guild: NonNullable<ChatInputCommandInteraction['guild']>, season: Season): SeasonResourceState {
  if (!season.discordCategoryId) return 'missing';
  return guild.channels.cache.get(season.discordCategoryId)?.type === ChannelType.GuildCategory ? 'present' : 'stale';
}

function seasonChannelState(
  guild: NonNullable<ChatInputCommandInteraction['guild']>,
  discordResourceId: string | undefined,
  categoryId: string | null,
): SeasonResourceState {
  if (!discordResourceId) return 'missing';
  const channel = guild.channels.cache.get(discordResourceId);
  if (channel?.type !== ChannelType.GuildText) return 'stale';
  return channel.parentId === categoryId ? 'present' : 'misparented';
}

export const seasonCommand = new SlashCommandBuilder()
  .setName('season')
  .setDescription('Create and manage season channels.')
  .setDMPermission(false)
  .addSubcommand((subcommand) =>
    subcommand
      .setName('create')
      .setDescription('Create the channels for a new season and make it active.')
      .addIntegerOption((option) =>
        option.setName('number').setDescription('Season number, such as 2.').setRequired(true).setMinValue(1),
      )
      .addStringOption((option) =>
        option
          .setName('name')
          .setDescription('Optional category name; replaces the default YSL Season N.')
          .setRequired(false)
          // Discord category names are capped at 100 characters. Rejecting
          // this at the option level (enforced client-side by Discord)
          // means an over-length name never reaches createSeason() at
          // all -- a season row persisted with an unusable category name
          // would otherwise be stuck, since a retry deliberately ignores
          // any name supplied after the first attempt.
          .setMaxLength(100),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('status')
      .setDescription('Check whether a season category and its channels are present.')
      .addIntegerOption((option) =>
        option.setName('number').setDescription('Season number to check; defaults to the active season.').setMinValue(1),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('close')
      .setDescription('Preview or close the active season without changing its channels.')
      .addIntegerOption((option) =>
        option
          .setName('number')
          .setDescription('Season number shown in the preview; required with confirm:true.')
          .setMinValue(1)
          .setRequired(false),
      )
      .addBooleanOption((option) =>
        option.setName('confirm').setDescription('Choose true to archive the active season.').setRequired(false),
      )
      .addBooleanOption((option) =>
        option.setName('checked').setDescription('Only if Rat asks: you checked the interrupted player changes by hand.').setRequired(false),
      ),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('clear-rosters')
      .setDescription('Off-season: save a copy of Current Rosters, tag its players, then clear it.')
      .addBooleanOption((option) => option.setName('confirm').setDescription('Choose true after reading the preview.')),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('remove-roles')
      .setDescription('Off-season: remove every team and division role from members.')
      .addBooleanOption((option) =>
        option.setName('free_agents').setDescription('Choose true to remove the Free Agent role too.').setRequired(true))
      .addBooleanOption((option) => option.setName('confirm').setDescription('Choose true after reading the preview.')),
  )
  .addSubcommand((subcommand) =>
    subcommand
      .setName('start')
      .setDescription('Check the new season sheets, then reconnect rosters and player changes.')
      .addIntegerOption((option) => option.setName('number').setDescription('New season number, such as 2.').setRequired(true).setMinValue(1))
      .addStringOption((option) => option.setName('public_sheet').setDescription('Link to the new public roster sheet.').setRequired(true).setMaxLength(300))
      .addBooleanOption((option) => option.setName('confirm').setDescription('Choose true after reading the preview.')),
  );

export async function handleSeasonCommand(
  interaction: ChatInputCommandInteraction, storage: SeasonWorkspaceStore, turnover?: SeasonTurnoverDeps,
) {
  if (!interaction.guild) {
    await interaction.reply({ content: 'This command can only be used in the YSL server.', flags: MessageFlags.Ephemeral });
    return;
  }

  const member = await interaction.guild.members.fetch(interaction.user.id);
  if (!(await requireAccess(interaction, member, 'ADMIN'))) return;

  const guild = interaction.guild;
  const subcommand = interaction.options.getSubcommand();
  if (turnover && ['close', 'clear-rosters', 'remove-roles', 'start'].includes(subcommand)) {
    await handleSeasonTurnover(interaction, turnover);
    return;
  }
  if (subcommand === 'status') {
    const leagueLines = turnover ? seasonTurnoverStatus(turnover.db, guild.id) : [];
    const requestedNumber = interaction.options.getInteger('number');
    const season = requestedNumber === null
      ? await storage.getActiveSeason(guild.id)
      : await storage.getSeasonByNumber(guild.id, requestedNumber);

    if (!season) {
      await interaction.reply({
        content: [requestedNumber === null
          ? 'No season is currently active.'
          : `Season ${requestedNumber} does not exist.`, ...leagueLines].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await guild.channels.fetch();
    const channelStates = await Promise.all(
      SEASON_CHANNELS.map(async (spec) => {
        const managed = await storage.getActiveManagedResourceByLogicalKey(
          guild.id,
          seasonChannelLogicalKey(season.seasonNumber, spec.key),
        );
        return `- ${spec.name}: ${seasonResourceLabel(seasonChannelState(guild, managed?.discordResourceId, season.discordCategoryId))}`;
      }),
    );
    await interaction.editReply({
      content: [
        `**Season ${season.seasonNumber} status**`,
        `Status: ${season.status === 'active' ? 'Active' : season.status === 'archived' ? 'Closed' : 'Not active'}`,
        `Category: ${seasonResourceLabel(seasonCategoryState(guild, season))}`,
        'Channels:',
        ...channelStates,
        ...leagueLines,
      ].join('\n'),
    });
    return;
  }

  if (subcommand === 'close') {
    const activeSeason = await storage.getActiveSeason(guild.id);
    if (!activeSeason) {
      await interaction.reply({ content: 'No season is currently active.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.options.getBoolean('confirm') !== true) {
      await interaction.reply({
        content: [
          `**Close season ${activeSeason.seasonNumber}?**`,
          `Category: ${activeSeason.categoryName}`,
          'This archives the season record and cannot be undone. Its Discord category and channels will remain unchanged.',
          `Re-run \`/season close number:${activeSeason.seasonNumber} confirm:true\` to continue.`,
        ].join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const confirmedSeasonNumber = interaction.options.getInteger('number');
    if (confirmedSeasonNumber === null) {
      await interaction.reply({
        content: 'Confirmation must include the season number from the preview. Run `/season close` again and use the exact command it provides.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (confirmedSeasonNumber !== activeSeason.seasonNumber) {
      await interaction.reply({
        content: `Season ${confirmedSeasonNumber} is no longer active, so it was not closed. Run \`/season close\` again to preview the current active season.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const archivedSeason = await storage.archiveSeason(guild.id, activeSeason.id);
    if (!archivedSeason) {
      await interaction.reply({
        content: 'The active season changed before it could be closed. No change was made; run `/season close` again.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      content: `Season ${archivedSeason.seasonNumber} (${archivedSeason.categoryName}) is now archived. Its Discord category and channels were not changed.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (subcommand !== 'create') return;

  const seasonNumber = interaction.options.getInteger('number', true);
  const displayName = interaction.options.getString('name');

  const activeSeason = await storage.getActiveSeason(guild.id);
  const existingForNumber = await storage.getSeasonByNumber(guild.id, seasonNumber);
  const eligibility = evaluateSeasonCreateEligibility(activeSeason, existingForNumber);

  if (eligibility.outcome === 'blocked-active-season') {
    await interaction.reply({
      content: `Season ${eligibility.activeSeasonNumber} is currently active. Close or archive the active season before creating another.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (eligibility.outcome === 'blocked-archived-conflict') {
    await interaction.reply({
      content: `Season ${seasonNumber} already exists and is archived. Choose a different season number.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await guild.channels.fetch();
  await guild.roles.fetch();

  // A retry reuses the row a prior, partially-completed attempt already
  // inserted rather than calling createSeason() again (which would just hit
  // the UNIQUE (guild_id, season_number) constraint). Its category_name was
  // already computed and fixed at first creation -- any `name` supplied on
  // this retry is ignored, matching the naming contract's "computed once,
  // never re-derived" rule.
  const season: Season =
    eligibility.outcome === 'retry-existing' && existingForNumber
      ? existingForNumber
      : await storage.createSeason({ guildId: guild.id, seasonNumber, displayName });

  const categoryName = season.categoryName;
  const resolveRoleId = (roleName: string) => guild.roles.cache.find((role) => role.name === roleName)?.id;
  const otherSeasonCategoryIds = new Set(
    (await storage.listSeasons(guild.id))
      .filter((existingSeason) => existingSeason.id !== season.id && existingSeason.discordCategoryId)
      .map((existingSeason) => existingSeason.discordCategoryId as string),
  );

  // --- Category resolution: same exact/ambiguous/none discipline #16
  // establishes for server-scaffold resources. The category id lives on the
  // season row itself (1:1), not in managed_resources.
  let category: CategoryChannel | undefined;
  if (season.discordCategoryId) {
    const resolved = guild.channels.cache.get(season.discordCategoryId);
    if (resolved && resolved.type === ChannelType.GuildCategory) category = resolved;
  }

  let categoryAmbiguous = false;
  if (!category) {
    const candidates: CandidateResource[] = guild.channels.cache
      .filter((channel) => channel.type === ChannelType.GuildCategory && !otherSeasonCategoryIds.has(channel.id))
      .map((channel) => ({ discordId: channel.id, name: channel.name, kind: 'category', parentId: null }));
    const match = classifyMatch(candidates, { name: categoryName, kind: 'category', parentId: null });

    if (match.outcome === 'ambiguous') {
      categoryAmbiguous = true;
    } else if (match.outcome === 'exact') {
      category = guild.channels.cache.get(match.candidate.discordId) as CategoryChannel;
      await storage.setSeasonDiscordCategoryId(season.id, category.id);
    } else {
      category = await guild.channels.create({
        name: categoryName,
        type: ChannelType.GuildCategory,
        reason: 'Ratatoskr season bootstrap',
      });
      await storage.setSeasonDiscordCategoryId(season.id, category.id);
    }
  }

  if (categoryAmbiguous || !category) {
    await interaction.editReply(
      `Season ${seasonNumber}'s category "${categoryName}" could not be chosen: another category not owned by Rat has that name. ` +
        'Resolve it manually in Discord (rename or remove the duplicate), then re-run `/season create` to continue. Nothing was activated.',
    );
    return;
  }

  // --- Channel resolution: create-or-adopt each canonical channel,
  // registering it into managed_resources (scaffoldDomain: 'season') as it
  // succeeds, exactly as #16 does for the server scaffold. Candidates span
  // the whole guild (not just this category) so a same-named channel under
  // the wrong parent is reported ambiguous instead of silently duplicated.
  const created: string[] = [];
  const adopted: string[] = [];
  const ambiguous: string[] = [];
  const currentSeasonLogicalPrefix = `season:${season.seasonNumber}:`;
  const otherSeasonChannelIds = new Set(
    (await storage.listManagedResourcesByDomain(guild.id, 'season', 'active'))
      .filter((resource) => !resource.logicalKey.startsWith(currentSeasonLogicalPrefix))
      .map((resource) => resource.discordResourceId),
  );

  for (const spec of SEASON_CHANNELS) {
    const logicalKey = seasonChannelLogicalKey(season.seasonNumber, spec.key);
    const permissionOverwrites = resolveChannelPermissionOverwrites(guild.roles.everyone.id, resolveRoleId, STAFF_ROLES, spec);

    const managed = await storage.getActiveManagedResourceByLogicalKey(guild.id, logicalKey);
    if (managed) {
      const resolved = guild.channels.cache.get(managed.discordResourceId);
      // Also require the parent to still match, not just the type -- e.g.
      // if the season category was deleted and recreated (a new Discord id,
      // updated via setSeasonDiscordCategoryId), a previously registered
      // channel would otherwise be silently "accepted" even though it no
      // longer actually sits inside the current category. Deliberately NOT
      // checking resolved.name === spec.name: name is presentational only
      // (#31 Defect 2) -- a config-side rename of spec.name must not make an
      // otherwise-valid managed channel look stale, or this would reintroduce
      // the exact orphan-and-duplicate bug authored keys exist to prevent.
      if (resolved && resolved.type === ChannelType.GuildText && resolved.parentId === category.id) {
        if (permissionOverwrites) {
          await resolved.permissionOverwrites.set(permissionOverwrites, 'Ratatoskr season bootstrap permission reconciliation');
        }
        continue;
      }
      // The channel this row pointed at is gone, changed type, or drifted
      // out of the season category -- retire the row before falling
      // through to re-match/re-create, same as bootstrap-guild.ts's "stale
      // managed channel" handling, so it doesn't keep shadowing the
      // logical key on every future run.
      await storage.markManagedResourceObsolete(managed.id);
    }

    const candidates: CandidateResource[] = guild.channels.cache
      .filter(
        (channel) =>
          !otherSeasonChannelIds.has(channel.id) &&
          (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildVoice),
      )
      .map((channel) => ({
        discordId: channel.id,
        name: channel.name,
        kind: channel.type === ChannelType.GuildVoice ? 'voice_channel' : 'text_channel',
        parentId: channel.parentId,
      }));
    const match = classifyMatch(candidates, { name: spec.name, kind: 'text_channel', parentId: category.id });

    if (match.outcome === 'ambiguous') {
      ambiguous.push(spec.name);
      continue;
    }

    if (match.outcome === 'exact') {
      const channel = guild.channels.cache.get(match.candidate.discordId) as TextChannel;
      await storage.insertManagedResource({
        discordResourceId: channel.id,
        guildId: guild.id,
        resourceType: 'text_channel',
        logicalKey,
        parentResourceId: category.id,
        scaffoldDomain: 'season',
      });
      if (permissionOverwrites) {
        await channel.permissionOverwrites.set(permissionOverwrites, 'Ratatoskr season bootstrap permission reconciliation');
      }
      adopted.push(spec.name);
      continue;
    }

    const channel = await guild.channels.create({
      name: spec.name,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites,
      reason: 'Ratatoskr season bootstrap',
    });
    await storage.insertManagedResource({
      discordResourceId: channel.id,
      guildId: guild.id,
      resourceType: 'text_channel',
      logicalKey,
      parentResourceId: category.id,
      scaffoldDomain: 'season',
    });
    created.push(spec.name);
  }

  if (ambiguous.length > 0) {
    await interaction.editReply(
      [
        `Season ${seasonNumber} (${categoryName}) category is ready, but ${ambiguous.length} channels could not be chosen safely and were left unchanged: ${ambiguous.join(', ')}.`,
        `Created: ${created.length ? created.join(', ') : 'none'}`,
        `Existing channels used: ${adopted.length ? adopted.join(', ') : 'none'}`,
        'Check for duplicate channel names or channels in the wrong category in Discord, then run `/season create` to finish. The season was not activated.',
      ].join('\n'),
    );
    return;
  }

  // Only activate once every channel is confirmed created/adopted -- never
  // report success, and never flip the season active, on a partial
  // provisioning run. Uses activateSeasonIfNoneActive rather than
  // setActiveSeason: two concurrent /season create invocations can both
  // have observed "no active season" before either got here, and the
  // fail-closed contract means the loser must abort, not silently replace
  // whichever one won.
  try {
    await storage.activateSeasonIfNoneActive(guild.id, season.id);
  } catch (error) {
    if (error instanceof SeasonAlreadyActiveError) {
      await interaction.editReply(
        [
          `Season ${seasonNumber} (${categoryName}) has its channels set up, but season ${error.activeSeasonNumber} became active in the meantime.`,
          'Nothing was activated to avoid silently replacing it -- re-run `/season create` once that season is closed to activate this one.',
        ].join('\n'),
      );
      return;
    }
    throw error;
  }

  await interaction.editReply(
    [
      `Season ${seasonNumber} (${categoryName}) is set up and now active.`,
      `Created: ${created.length ? created.join(', ') : 'none'}`,
      `Existing channels used: ${adopted.length ? adopted.join(', ') : 'none'}`,
    ].join('\n'),
  );
}
