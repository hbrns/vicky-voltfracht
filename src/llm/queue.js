/**
 * Single-concurrency FIFO worker queue: exactly one LLM request runs at a
 * time so the GPU is never contended and VRAM OOM is avoided.
 */
export class SequentialQueue {
  constructor() {
    this.tail = Promise.resolve();
    this.pending = 0;
    this.completed = 0;
  }

  /**
   * Enqueue a job. Jobs run strictly in FIFO order, one at a time.
   * @template T
   * @param {() => Promise<T>} job
   * @returns {Promise<T>}
   */
  enqueue(job) {
    this.pending += 1;
    const result = this.tail.then(() => job());
    // Keep the chain alive even if a job rejects; the caller still gets the error.
    this.tail = result.then(
      () => {
        this.pending -= 1;
        this.completed += 1;
      },
      () => {
        this.pending -= 1;
      },
    );
    return result;
  }

  get stats() {
    return { pending: this.pending, completed: this.completed };
  }

  /** Resolves when all currently queued jobs have settled. */
  async drain() {
    await this.tail;
  }
}
