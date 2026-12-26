import { forgetMissingLeaguePanel } from '../db/repositories/leagueAudits.js';
import { createHash } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Client,
  type Message,
  type Collection,
} from 'discord.js';
import type Database from 'better-sqlite3';
import { getValidatedStaffChannel } from './operationalErrors.js';
import type { LeagueAuditCardPort } from './leagueAudit.js';

export function hasLeagueStatusReceipt(message: Pick<Message, 'nonce' | 'embeds' | 'components'>, reference: string): boolean {
  return String(message.nonce ?? '') === nonceFor(reference)
    || message.embeds.some(embed => embed.footer?.text.endsWith(reference))
    || message.components.some(row => 'components' in row && row.components.some(component => 'customId' in component && component.customId === `league-ops:open:${reference}`));
}

function nonceFor(reference: string): string {
  return createHash('sha256').update(reference).digest('hex').slice(0, 24);
}

export function leagueStatusCardColor(description: string, title?: string): number {
  if (title === 'League Status · Off-season') return 0x6B7280;
  if (title?.startsWith('League Status · ')) return title === 'League Status · All clear' ? 0x358653 : 0xC43C35;
  // Pending saved cards may still contain the previous wording after deploy.
  return /^(All clear — no roster problems\.|Rosters: No problems found\.|(?:Roster )?[Ss]tatus: Healthy)/.test(description) ? 0x358653 : 0xC43C35;
}

export function isResolvedLeagueAlertMessage(
  message: { author: { id: string }; content: string },
  botUserId: string | undefined,
  references: ReadonlySet<string>,
): boolean {
  if (!botUserId || message.author.id !== botUserId || !message.content.startsWith('Ratatoskr could not finish **')) return false;
  const reference = message.content.match(/^Reference: (\S+)\s*$/m)?.[1];
  return Boolean(reference && references.has(reference));
}

export function isLegacyResolvedLeagueAlertMessage(
  message: { author: { id: string }; content: string; createdTimestamp: number },
  botUserId: string | undefined,
  verifiedBefore: string,
): boolean {
  return Boolean(botUserId && message.author.id === botUserId && message.createdTimestamp < Date.parse(verifiedBefore)
    && /^Ratatoskr could not finish \*\*(?:League roster audit (?:repair|review)|(?:fixing|reviewing) roster problems)\*\*\./.test(message.content)
    && /^Reference: [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\s*$/mi.test(message.content));
}

export function createLeagueAuditCardPort(
  client: Client,
  db: Database.Database,
  guildId: string,
): LeagueAuditCardPort {
  return {
    async deleteLegacyResolvedAlerts(verifiedBefore, previouslyScannedBefore) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      const bot = channel.guild.members.me ?? await channel.guild.members.fetchMe();
      if (!channel.permissionsFor(bot)?.has(PermissionFlagsBits.ReadMessageHistory))
        throw new Error('bot cannot read staff-ops history for legacy league alert cleanup');
      await deleteLegacyResolvedLeagueAlerts(channel.messages, client.user?.id, verifiedBefore, previouslyScannedBefore);
    },
    async deleteResolvedAlerts(references) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      const bot = channel.guild.members.me ?? await channel.guild.members.fetchMe();
      if (!channel.permissionsFor(bot)?.has(PermissionFlagsBits.ReadMessageHistory))
        throw new Error('bot cannot read staff-ops history for resolved league alert cleanup');
      const resolved = new Set(references);
      let before: string | undefined;
      while (true) {
        const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        for (const message of messages.values()) {
          if (!isResolvedLeagueAlertMessage(message, client.user?.id, resolved)) continue;
          try { await message.delete(); }
          catch (error) {
            if (!(error && typeof error === 'object' && 'code' in error && error.code === RESTJSONErrorCodes.UnknownMessage)) throw error;
          }
        }
        if (messages.size < 100) return;
        const oldest = messages.last();
        if (!oldest || oldest.id === before) throw new Error('Resolved league alert cleanup could not advance history pagination');
        before = oldest.id;
      }
    },
    async findByReference(reference) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      const bot = channel.guild.members.me ?? await channel.guild.members.fetchMe();
      if (!channel.permissionsFor(bot)?.has(PermissionFlagsBits.ReadMessageHistory)) {
        throw new Error('bot cannot read staff-ops history for league audit recovery');
      }
      let before: string | undefined;
      while (true) {
        const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        const match = messages.find((message) => message.author.id === client.user?.id
          && hasLeagueStatusReceipt(message, reference));
        if (match) return match.id;
        if (messages.size < 100) return undefined;
        const oldest = messages.last();
        if (!oldest || oldest.id === before) return undefined;
        before = oldest.id;
      }
    },
    async send(card, reference) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      const message = await channel.send({
        embeds: [new EmbedBuilder()
          .setTitle(card.title)
          .setDescription(card.description.slice(0, 4096))
          .setFooter({ text: (card.title.startsWith('League Status · ') && card.actions?.some(action => action.id === 'league-ops:open') ? card.footer : `${card.footer} • ${reference}`).slice(0, 2048) })
          .setColor(leagueStatusCardColor(card.description, card.title))],
        components: card.actions?.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
          card.actions.map((action) => new ButtonBuilder()
            .setCustomId(`${action.id}:${reference}`)
            .setLabel(action.label)
            .setStyle(ButtonStyle.Primary)),
        )] : [],
        allowedMentions: { parse: [] },
        nonce: nonceFor(reference),
        enforceNonce: true,
      });
      return message.id;
    },
    async edit(messageId, card, reference) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      try {
        await channel.messages.edit(messageId, {
          embeds: [new EmbedBuilder().setTitle(card.title).setDescription(card.description.slice(0,4096)).setFooter({text:(card.title.startsWith('League Status · ') && card.actions?.some(action => action.id === 'league-ops:open') ? card.footer : `${card.footer} • ${reference}`).slice(0,2048)}).setColor(leagueStatusCardColor(card.description, card.title))],
          components: card.actions?.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(card.actions.map(action => new ButtonBuilder().setCustomId(`${action.id}:${reference}`).setLabel(action.label).setStyle(ButtonStyle.Primary)))] : [],
          allowedMentions: {parse:[]},
        });
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === RESTJSONErrorCodes.UnknownMessage) {
          forgetMissingLeaguePanel(db,guildId,messageId);
        }
        throw error;
      }
    },
    async delete(messageId) {
      const channel = await getValidatedStaffChannel(client, db, guildId);
      try {
        await channel.messages.delete(messageId);
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (code === RESTJSONErrorCodes.UnknownMessage) return;
        throw error;
      }
    },
  };
}

// The durable cutoff advances only after a complete successful scan/deletion.
export async function deleteLegacyResolvedLeagueAlerts(
  history: { fetch(options: { limit: number; before?: string }): Promise<Collection<string, {
    id: string; author: { id: string }; content: string; createdTimestamp: number; delete(): Promise<unknown>;
  }>> },
  botUserId: string | undefined,
  verifiedBefore: string,
  previouslyScannedBefore?: string,
): Promise<void> {
  let before: string | undefined;
  while (true) {
    const messages = await history.fetch({ limit: 100, ...(before ? { before } : {}) });
    for (const message of messages.values()) {
      if (previouslyScannedBefore && message.createdTimestamp < Date.parse(previouslyScannedBefore)) continue;
      if (!isLegacyResolvedLeagueAlertMessage(message, botUserId, verifiedBefore)) continue;
      try { await message.delete(); }
      catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === RESTJSONErrorCodes.UnknownMessage)) throw error;
      }
    }
    if (messages.size < 100 || (previouslyScannedBefore
      && messages.last()!.createdTimestamp < Date.parse(previouslyScannedBefore))) return;
    const oldest = messages.last();
    if (!oldest || oldest.id === before) throw new Error('Legacy league alert cleanup could not advance history pagination');
    before = oldest.id;
  }
}
