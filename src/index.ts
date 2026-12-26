import 'dotenv/config';
import { createLeagueOpsRuntime } from './services/leagueOpsRuntime.js';
import { observeLeagueMember, scheduleDirtyLeagueCheck } from './services/leagueReconciliation.js';
import type { LeagueJobWorker } from './services/leagueJobWorker.js';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { handleInteraction, registerGuildCommands } from './commands/index.js';
import { env } from './config/env.js';
import { openApplicationStorage } from './storage/index.js';
import { syncCaptainAccess } from './services/divisions.js';
import { tryHandleScoutEmojiBinding } from './services/scoutEmojiBinding.js';
import { handleScoutSignupReactionAdd, handleScoutSignupReactionRemove } from './services/scoutSignups.js';
import { reconcileActiveScoutSignups, refreshScoutMemberReadiness } from './services/scoutSignups.js';
import { reconcileScoutControlPanels } from './services/scoutControlPanel.js';
import { reconcileCancelledScoutSignupPosts } from './services/scoutCancel.js';
import { reconcileFinishedScoutPosts } from './services/scoutFinish.js';
import { reconcilePostingScoutSetups } from './services/scoutCreate.js';
import { reconcilePendingScoutPublishes, reconcilePendingScoutRosterUpdates } from './services/scoutPublish.js';
import { getValidatedStaffChannel, reportOperationalError } from './services/operationalErrors.js';
import { handleInteractionError, leagueTransactionReconciliationContext } from './services/interactionErrors.js';
import { startScoutNotificationWorker } from './services/scoutNotifications.js';
import { processDueScoutLifecycleCleanups } from './services/scoutLifecycleCleanup.js';
import { sqliteScoutLifecycleCleanupDependencies } from './services/scoutLifecycleCleanupCompatibility.js';
import { refreshScoutStatusCardSafely, type ScoutCardDependencies } from './services/scoutCardLifecycle.js';
import type { ScoutSignupDependencies } from './services/scoutSignups.js';
import { loadLeagueOperationsConfig } from './config/league-operations.js';
import { createGoogleLeagueSheetsGateway, LeagueSheetsService } from './services/leagueSheets.js';
import { SeasonSheetsService } from './services/seasonSheets.js';
import { connectedSheetsConfig } from './db/repositories/leagueSeasons.js';
import { DiscordLeagueGateway } from './services/leagueDiscord.js';
import { reconcilePendingLeagueTransactions } from './services/leagueTransactions.js';
import { runIsolatedStartupRecovery } from './services/startupRecovery.js';
import { startLeagueAuditWorker } from './services/leagueAudit.js';
import { handleInhouseRoleReaction, reconcileInhouseRoles, startInhouseRoleWorker } from './services/inhouseRoles.js';
import { inhouseDivisionHints } from './services/inhouseBalance.js';
import { installGuildRoleInventory } from './services/guildRoleInventory.js';

// Opened before login: a database that can't be opened/migrated fails
// startup immediately rather than letting the bot come online without
// durable storage.
const storage = openApplicationStorage();
const db = storage.legacyDatabase;
console.log(`Storage ready (${storage.backend}).`);

// League mutations are a configured production capability. Validate every
// required ID and the service-account payload before Discord login so Railway
// restarts a bad deployment instead of leaving an apparently-online bot with
// part of startup silently skipped.
const leagueConfig = loadLeagueOperationsConfig();
const leagueSheetsConnection = createGoogleLeagueSheetsGateway();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildExpressions,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
});
const stopGuildRoleInventory = installGuildRoleInventory(client, db, env.DISCORD_GUILD_ID);

const scoutCardDependencies: ScoutCardDependencies = {
  storage: storage.scoutReadinessCards,
  operationScope: storage.operationScope,
  reportError: (targetClient, context, error) => reportOperationalError(targetClient, db, context, error),
};

const scoutSignupDependencies: ScoutSignupDependencies = {
  storage: storage.scoutSignups,
  operationScope: storage.operationScope,
  divisionHints: (guild, ids) => inhouseDivisionHints(db, guild, ids),
  refreshStatusCard: async (targetClient, setupId) => refreshScoutStatusCardSafely(targetClient, scoutCardDependencies, setupId),
  reportError: async (context, error) => {
    await reportOperationalError(client, db, context, error);
  },
};

let stopScoutNotificationWorker: (() => void) | undefined;
let leagueWorker: LeagueJobWorker | undefined;
let stopLeagueOps: (() => void) | undefined;
let stopLeagueAuditWorker: (() => void) | undefined;
let stopInhouseRoles: (() => void) | undefined;

async function shutdown() {
  stopLeagueOps?.();
  stopLeagueAuditWorker?.();
  stopScoutNotificationWorker?.();
  stopInhouseRoles?.();
  stopGuildRoleInventory();
  await client.destroy();
  await storage.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Backstop, not the fix itself: discord.js constructs Client with
// captureRejections, so a rejection escaping any async event listener
// becomes a Client 'error' event rather than a bare unhandled rejection --
// and an 'error' event with no listener is rethrown by Node, killing the
// process. Every listener below already catches its own errors, but this
// still logs rather than crashes if a future listener (or a discord.js
// internal path) doesn't (#34).
client.on('error', (error) => console.error('Discord client error:', error));

// Deliberately NOT a swallow-and-continue handler (Codex review on #35):
// Node 20 terminates the process by default on an unhandled rejection, and
// that default is what lets Railway notice a genuine failure -- e.g.
// client.login() below is unawaited, so a bad token or failed initial
// connection would otherwise leave the process alive but never actually
// online, invisible to any restart/alerting that keys off a process exit.
// This only makes the failure legible before that same default behavior
// takes over, it doesn't change the outcome.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
  process.exit(1);
});

client.once('clientReady', async () => {
  console.log(`Ratatoskr online as ${client.user?.tag ?? 'unknown user'}`);
  await registerGuildCommands(client, env.DISCORD_GUILD_ID);
  console.log('Guild slash commands registered.');
  const leagueGuild = await client.guilds.fetch(env.DISCORD_GUILD_ID);
  const leagueSheets = new LeagueSheetsService(leagueSheetsConnection.gateway,
    connectedSheetsConfig(db, leagueGuild.id, leagueSheetsConnection.config));
  const leagueDiscord = new DiscordLeagueGateway(leagueGuild, leagueConfig.transactionsChannelId, {},
    () => getValidatedStaffChannel(client, db, leagueGuild.id));
  const leagueRecovered = await runIsolatedStartupRecovery(
    'League transaction recovery',
    async () => {
      await reconcilePendingLeagueTransactions({
        db,
        sheets: leagueSheets,
        discord: leagueDiscord,
        reportError: async (reference, error) => reportOperationalError(
          client,
          db,
          leagueTransactionReconciliationContext(
            env.DISCORD_GUILD_ID,
            error instanceof Error ? error.message : String(error),
          ),
          error,
          { reference, retryUndelivered: true },
        ),
      });
    },
    async (error) => {
      await reportOperationalError(
        client,
        db,
        { guildId: env.DISCORD_GUILD_ID, action: 'League transaction startup recovery' },
        error,
      );
    },
  );
  console.log(leagueRecovered
    ? 'Pending league transaction notices reconciled.'
    : 'League transaction recovery failed; continuing existing Scout startup.');
  const runtime = createLeagueOpsRuntime({db,operationScope:storage.operationScope,client,guild:leagueGuild,sheets:leagueSheets,
    seasonSheets:new SeasonSheetsService(leagueSheetsConnection.gateway,leagueSheetsConnection.config.adminSpreadsheetId),
    freeAgentRoleId:leagueConfig.freeAgentRoleId,transactionsChannelId:leagueConfig.transactionsChannelId});
  const { registerLeagueOpsUi } = await import('./services/leagueOpsUi.js');
  let stopLeagueOpsUi = () => {};
  try {
    stopLeagueOpsUi = registerLeagueOpsUi({ scope: storage.operationScope, db, client, guild: leagueGuild,
      worker: runtime.worker, replacement: runtime.accountReplacement, sheets: leagueSheets, discord: leagueDiscord,
      freeAgentRoleId: leagueConfig.freeAgentRoleId });
  } catch { console.error('Private League Ops UI unavailable; read-only legacy review remains available.'); }
  leagueWorker = runtime.worker;
  stopLeagueOps = () => { stopLeagueOpsUi(); runtime.stop(); };
  await leagueWorker.recover();
  leagueWorker.enqueue('audit',{trigger:'startup'},'audit:startup');
  leagueWorker.enqueue('panel',{},'panel');
  scheduleDirtyLeagueCheck(db,leagueWorker);
  leagueWorker.start();
  stopLeagueAuditWorker = startLeagueAuditWorker({db,guildId:env.DISCORD_GUILD_ID,run:async () => { leagueWorker!.enqueue('audit',{trigger:'scheduled'},'audit:scheduled'); }});
  await reconcilePostingScoutSetups(client, db);
  console.log('Pending scout signup posts reconciled.');
  await reconcilePendingScoutPublishes(client, db);
  console.log('Pending scout publishes reconciled.');
  const scoutLifecycleCleanupDependencies = sqliteScoutLifecycleCleanupDependencies(
    client,
    db,
    storage.scoutLifecycleCleanup,
    storage.operationScope,
  );
  await processDueScoutLifecycleCleanups(scoutLifecycleCleanupDependencies);
  console.log('Due scout lifecycles reconciled.');
  await reconcilePendingScoutRosterUpdates(client, db);
  console.log('Pending published roster updates reconciled.');
  await reconcileActiveScoutSignups(client, scoutSignupDependencies);
  console.log('Active scout signups reconciled.');
  await reconcileCancelledScoutSignupPosts(client, db);
  console.log('Cancelled scout signup posts reconciled.');
  await reconcileFinishedScoutPosts(client, db);
  console.log('Finished scout posts reconciled.');
  await reconcileScoutControlPanels(client, db);
  console.log('Scout control panels reconciled.');
  stopScoutNotificationWorker = await startScoutNotificationWorker(client, {
    storage: storage.scoutNotificationDelivery,
    operationScope: storage.operationScope,
    beforeNotifications: (now) => processDueScoutLifecycleCleanups(scoutLifecycleCleanupDependencies, now),
    reportError: async (context, error) => {
      await reportOperationalError(client, db, context, error);
    },
  });
  console.log('Scout notification worker started.');
  const reportInhouseError = async (error: unknown) => {
    await reportOperationalError(client, db, { guildId: env.DISCORD_GUILD_ID, action: 'Inhouse opt-in role recovery' }, error);
  };
  await runIsolatedStartupRecovery('Inhouse opt-in recovery', async () => {
    await reconcileInhouseRoles(client, db, env.DISCORD_GUILD_ID, reportInhouseError);
  }, reportInhouseError);
  stopInhouseRoles = startInhouseRoleWorker(client, db, env.DISCORD_GUILD_ID, reportInhouseError);
});

client.on('interactionCreate', async (interaction) => {
  try {
    await handleInteraction(interaction, storage, scoutSignupDependencies);
  } catch (error) {
    await handleInteractionError(interaction, db, error, env.DISCORD_GUILD_ID);
  }
});

client.on('guildMemberUpdate', async (_oldMember, newMember) => {
  leagueMembershipChanged(newMember.guild.id,newMember.id,newMember.user.bot ? undefined : {discordId:newMember.id,displayName:newMember.displayName,roleIds:[...newMember.roles.cache.keys()]});
  try {
    await syncCaptainAccess(newMember);
  } catch (error) {
    console.error(`Captain access reconciliation failed for ${newMember.id}`, error);
  }
  await scoutMembershipChanged(newMember.guild.id, newMember.id);
});

async function scoutMembershipChanged(guildId: string, userId: string) {
  try { await refreshScoutMemberReadiness(client, scoutSignupDependencies, guildId, { userId }); }
  catch (error) { await reportOperationalError(client, db, { guildId, action: 'Scout membership refresh' }, error); }
}

function leagueMembershipChanged(guildId: string, discordId: string, member: {discordId:string;displayName:string;roleIds:string[]} | null | undefined) {
  if (!leagueWorker || guildId !== leagueWorker.guildId || member === undefined) return;
  try { observeLeagueMember(db,leagueWorker,member,discordId); }
  catch (error) { console.error('League member event could not be queued:',error); }
}
client.on('guildMemberAdd', async member => {
  leagueMembershipChanged(member.guild.id,member.id,member.user.bot ? undefined : {discordId:member.id,displayName:member.displayName,roleIds:[...member.roles.cache.keys()]});
  await scoutMembershipChanged(member.guild.id,member.id);
});
client.on('guildMemberRemove', async member => {
  leagueMembershipChanged(member.guild.id,member.id,member.user?.bot ? undefined : null);
  await scoutMembershipChanged(member.guild.id,member.id);
});
client.on('userUpdate', (_oldUser,user) => {
  const guild = client.guilds.cache.get(env.DISCORD_GUILD_ID);
  const member = guild?.members.cache.get(user.id);
  if (member && !user.bot) leagueMembershipChanged(member.guild.id,user.id,{discordId:user.id,displayName:member.displayName,roleIds:[...member.roles.cache.keys()]});
});
client.on('roleDelete', async (role) => {
  try { await refreshScoutMemberReadiness(client, scoutSignupDependencies, role.guild.id, { eligibilityRoleId: role.id }); }
  catch (error) { await reportOperationalError(client, db, { guildId: role.guild.id, action: 'Scout eligibility role removal' }, error); }
});

client.on('messageReactionAdd', async (reaction, user) => {
  try {
    if (await handleInhouseRoleReaction(client, db, reaction, user, true)) return;
    if (await tryHandleScoutEmojiBinding(reaction, user, storage.scoutConfiguration)) return;
    await handleScoutSignupReactionAdd(reaction, user, scoutSignupDependencies);
  } catch (error) {
    await reportOperationalError(client, db, { guildId: reaction.message.guildId ?? env.DISCORD_GUILD_ID, action: 'Scout signup reaction add' }, error);
  }
});

client.on('messageReactionRemove', async (reaction, user) => {
  try {
    if (await handleInhouseRoleReaction(client, db, reaction, user, false)) return;
    await handleScoutSignupReactionRemove(reaction, user, scoutSignupDependencies);
  } catch (error) {
    await reportOperationalError(client, db, { guildId: reaction.message.guildId ?? env.DISCORD_GUILD_ID, action: 'Scout signup reaction remove' }, error);
  }
});

client.login(env.DISCORD_TOKEN);
