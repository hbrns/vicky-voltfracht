import { Client, GatewayIntentBits, Partials } from 'discord.js';

/**
 * discord.js client with the intents needed for message ingestion:
 * Guilds, GuildMessages and MessageContent.
 */
export function createDiscordClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  });
}
