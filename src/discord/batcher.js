/**
 * Groups consecutive messages from the same author in the same channel/thread
 * posted within BATCH_WINDOW_MINUTES, and enforces a token budget by
 * splitting batches and truncating wiki excerpts (~2,500 tokens / 10,000 chars).
 */
export const PROMPT_CHAR_BUDGET = 10_000;

export class Batcher {
  constructor(windowMinutes) {
    this.windowMs = windowMinutes * 60_000;
  }

  /**
   * @param {Array} messages normalized messages sorted by createdAt ascending
   * @returns {Array<Array>} batches of messages
   */
  batch(messages) {
    const batches = [];
    let current = [];
    for (const msg of messages) {
      const last = current[current.length - 1];
      if (
        last &&
        last.authorId === msg.authorId &&
        last.channelId === msg.channelId &&
        last.threadId === msg.threadId &&
        msg.createdAt - last.createdAt <= this.windowMs
      ) {
        current.push(msg);
      } else {
        if (current.length) batches.push(current);
        current = [msg];
      }
    }
    if (current.length) batches.push(current);
    return batches;
  }

  /**
   * Ensure the combined prompt payload (messages + wiki excerpts) stays within
   * the character budget. Splits the batch and truncates excerpts as needed.
   * @param {Array} batch
   * @param {Array<{relPath:string, excerpt:string}>} wikiMatches
   */
  fitBudget(batch, wikiMatches) {
    const msgChars = batch.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    let remaining = PROMPT_CHAR_BUDGET - msgChars;
    const excerpts = [];
    for (const match of wikiMatches) {
      if (remaining <= 0) break;
      const excerpt = match.excerpt.slice(0, Math.max(0, remaining));
      excerpts.push({ ...match, excerpt });
      remaining -= excerpt.length;
    }
    return { batch, wikiMatches: excerpts };
  }
}
