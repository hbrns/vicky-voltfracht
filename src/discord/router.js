/**
 * Channel / parent-thread routing, dev filtering and context enrichment.
 *
 * Routing rules:
 *  - DIRECT_WIKI_CHANNELS: capture all non-bot messages.
 *  - DEV_FILTERED_CHANNELS: capture only messages from GAME_DEV_USER_ID.
 *  - Threads and forum posts resolve channel.parentId so they inherit the
 *    routing rules of their parent channel.
 */
export class Router {
  constructor(config) {
    this.config = config;
    this.direct = new Set(config.DIRECT_WIKI_CHANNEL_IDS);
    this.devFiltered = new Set(config.DEV_FILTERED_CHANNEL_IDS);
  }

  /**
   * Resolve the effective routing channel: for threads/forum posts this is
   * the parent channel id, otherwise the channel itself.
   */
  resolveChannelId(channel) {
    if (!channel) return null;
    // Threads/forum posts inherit routing from their parent channel. For a
    // regular text channel, parentId is the category id — NOT a routing
    // parent — so only threads resolve via parentId.
    return channel.isThread?.() ? channel.parentId : channel.id;
  }

  /**
   * Decide whether a message should be captured, and why.
   * Rules (from .env): DIRECT_WIKI_CHANNELS capture all non-bot messages;
   * DEV_FILTERED_CHANNELS capture only GAME_DEV_USER_ID messages (those also
   * get enriched context downstream).
   * @returns {{ capture: boolean, reason: string, isDev: boolean }}
   */
  route(message) {
    const channel = message.channel;
    const routingId = this.resolveChannelId(channel);
    if (!routingId) return { capture: false, reason: 'no-channel', isDev: false };
    if (message.author?.bot) return { capture: false, reason: 'bot-author', isDev: false };

    const isDev = message.author?.id === this.config.GAME_DEV_USER_ID;

    if (this.direct.has(routingId)) {
      return { capture: true, reason: 'direct-channel', isDev };
    }
    if (this.devFiltered.has(routingId) && isDev) {
      return { capture: true, reason: 'dev-in-filtered-channel', isDev: true };
    }
    return { capture: false, reason: 'filtered-out', isDev };
  }

  /**
   * Fetch up to `CONTEXT_MESSAGES_BEFORE` preceding messages for context.
   * If the message is inside a thread, also include the thread starter.
   */
  async fetchContext(message) {
    const context = [];
    const limit = this.config.CONTEXT_MESSAGES_BEFORE;
    if (limit <= 0) return context;

    try {
      const channel = message.channel;
      if (channel?.isThread?.()) {
        const starter = await channel.fetchStarterMessage().catch(() => null);
        if (starter && starter.id !== message.id) {
          context.push(formatContextMessage(starter));
        }
      }
      const preceding = await message.channel.messages.fetch({
        limit,
        before: message.id,
      });
      for (const m of preceding.values()) {
        if (m.id !== message.id) context.push(formatContextMessage(m));
      }
    } catch {
      // context enrichment is best-effort; never block ingestion
    }
    return context.slice(-limit);
  }
}

function formatContextMessage(m) {
  return {
    id: m.id,
    author: m.author?.username ?? 'unknown',
    content: m.content ?? '',
    createdAt: m.createdTimestamp,
  };
}
