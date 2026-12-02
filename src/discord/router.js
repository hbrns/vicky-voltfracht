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
    this.roadmap = new Set(config.ROADMAP_CHANNEL_IDS ?? []);
  }

  /**
   * Classify a routing channel id: 'roadmap' | 'direct' | 'dev-filtered' | 'none'.
   * Roadmap is checked first so a channel listed in both lists is treated as roadmap.
   */
  classifyChannel(channelId, isDev = false) {
    if (channelId && this.roadmap.has(channelId)) return 'roadmap';
    if (channelId && this.direct.has(channelId)) return 'direct';
    if (channelId && this.devFiltered.has(channelId) && isDev) return 'dev-filtered';
    return 'none';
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
   * @returns {{ capture: boolean, reason: string, isDev: boolean, channelKind: string }}
   */
  route(message) {
    const channel = message.channel;
    const routingId = this.resolveChannelId(channel);
    if (!routingId) return { capture: false, reason: 'no-channel', isDev: false, channelKind: 'none' };
    if (message.author?.bot) return { capture: false, reason: 'bot-author', isDev: false, channelKind: 'none' };

    const isDev = message.author?.id === this.config.GAME_DEV_USER_ID;
    const channelKind = this.classifyChannel(routingId, isDev);

    if (channelKind === 'roadmap' || channelKind === 'direct') {
      return { capture: true, reason: `${channelKind}-channel`, isDev, channelKind };
    }
    if (channelKind === 'dev-filtered') {
      return { capture: true, reason: 'dev-in-filtered-channel', isDev: true, channelKind };
    }
    return { capture: false, reason: 'filtered-out', isDev, channelKind };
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

/** Matches planning/roadmap phrasing in dev messages (de + en). */
const ROADMAP_HINT_RE =
  /\b(roadmap|entwicklungsplan|geplant|noch nicht umgesetzt|zielversion|später|spaeter|planned|not yet implemented)\b/i;

/**
 * Heuristic status hint for a proposal: 'roadmap' when the source channel is a
 * roadmap channel or the batch text reads as planning (not shipped facts).
 * @returns {'roadmap'|null}
 */
export function detectStatusHint(text, channelKind) {
  if (channelKind === 'roadmap') return 'roadmap';
  if (ROADMAP_HINT_RE.test(text ?? '')) return 'roadmap';
  return null;
}

const ROADMAP_PAGES = { de: 'de/references/roadmap.md', en: 'en/references/roadmap.md' };
const GERMAN_RE = /\b(der|die|das|und|nicht|ist|mit|für|fuer|noch|bereits|version|wir|ich)\b/i;

/**
 * Roadmap/planning content must never land on live wiki pages: divert the
 * target to references/roadmap.md in the matching language tree. The language
 * comes from the current target_page prefix, falling back to a German keyword
 * heuristic on the batch text (the roadmap channel is German).
 * @returns the target page to persist
 */
export function resolveTargetPage(targetPage, { channelKind, statusHint, text }) {
  if (channelKind !== 'roadmap' && statusHint !== 'roadmap') return targetPage;
  let lang = null;
  if (/^en\//i.test(targetPage)) lang = 'en';
  else if (/^de\//i.test(targetPage)) lang = 'de';
  else lang = GERMAN_RE.test(text ?? '') ? 'de' : 'en';
  return ROADMAP_PAGES[lang];
}

/**
 * True when targetPage is a de/ or en/ page whose counterpart in the other
 * language tree exists — reviewers must mirror the change in both trees.
 */
export function needsMirror(targetPage, knownPaths) {
  const m = /^(de|en)\/(.+)$/.exec(targetPage ?? '');
  if (!m) return false;
  const other = (m[1] === 'de' ? 'en' : 'de') + '/' + m[2];
  return knownPaths.includes(other);
}
