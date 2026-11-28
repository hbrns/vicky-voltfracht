const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Minimal client for the local Ollama /api/chat endpoint.
 * Sends num_ctx and think:false on every request to keep the KV cache inside
 * the RTX 2070's 8 GB VRAM, and passes a strict JSON Schema via `format`
 * for structured outputs.
 */
export class OllamaClient {
  constructor({ baseUrl, model, numCtx, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.model = model;
    this.numCtx = numCtx;
    this.timeoutMs = timeoutMs;
  }

  async #post(endpoint, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Ollama ${endpoint} returned ${res.status}: ${text.slice(0, 300)}`);
      }
      return res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Verify the server is reachable. */
  async ping() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: controller.signal });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Check whether the configured model is pulled locally. */
  async hasModel() {
    const data = await this.#post('/api/show', { name: this.model });
    return Boolean(data?.model || data?.modelfile);
  }

  /**
   * Chat with structured output.
   * @param {{ system: string, user: string, format: object }} params
   * @returns {Promise<string>} raw JSON string from the model
   */
  async chatJson({ system, user, format }) {
    const data = await this.#post('/api/chat', {
      model: this.model,
      stream: false,
      think: false, // disable reasoning traces to save KV cache
      options: { num_ctx: this.numCtx },
      format, // native Ollama JSON Schema structured output
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    });
    const content = data?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Ollama returned an empty message content');
    }
    return content;
  }
}
