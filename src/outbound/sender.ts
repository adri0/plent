import type { ChatAdapter, ChatRef } from '../channels/types.ts';
import type { Logger } from '../ops/logger.ts';

// The one way out for every message: one at a time for the whole app, at most about one per
// second, each after a "typing…" presence of 1 to 3 seconds depending on its length. Typing is
// a courtesy: if it fails, the message still goes.

export interface OutboundSenderOptions {
  adapter: ChatAdapter;
  logger: Logger;
  minIntervalMs?: number; // between two sends, anywhere
  typing?: boolean; // off in tests and the REPL
  // Waits before each retry of a failed send (e.g. WhatsApp briefly disconnected). The
  // message fails for good after the last one.
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface SendRequest {
  chat: ChatRef;
  text: string;
  quoteExternalId?: string | undefined;
}

export const MIN_INTERVAL_MS = 1_000;
export const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

// 1 s for a short message, up to 3 s for a long one.
export function typingMs(text: string): number {
  return Math.min(3_000, Math.max(1_000, 600 + text.length * 15));
}

export class OutboundSender {
  readonly #adapter: ChatAdapter;
  readonly #log: Logger;
  readonly #minIntervalMs: number;
  readonly #typing: boolean;
  readonly #retryDelaysMs: readonly number[];
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #tail: Promise<unknown> = Promise.resolve();
  #lastSentAt = Number.NEGATIVE_INFINITY;

  constructor(options: OutboundSenderOptions) {
    this.#adapter = options.adapter;
    this.#log = options.logger.child({ component: 'outbound' });
    this.#minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
    this.#typing = options.typing ?? true;
    this.#retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? Date.now;
  }

  // Resolves with the channel's id for the message once it's sent; rejects if sending failed.
  send(request: SendRequest): Promise<{ externalId: string }> {
    const result = this.#tail.then(() => this.#sendNow(request));
    this.#tail = result.catch(() => undefined);
    return result;
  }

  // Waits for everything queued so far.
  async idle(): Promise<void> {
    await this.#tail;
  }

  async #sendNow(request: SendRequest): Promise<{ externalId: string }> {
    if (this.#typing) {
      try {
        await this.#adapter.setTyping(request.chat, true);
        await this.#sleep(typingMs(request.text));
        await this.#adapter.setTyping(request.chat, false);
      } catch (error) {
        this.#log.warn({ err: error }, 'typing presence failed');
      }
    }

    // Typing counts towards the gap between two messages.
    const wait = this.#lastSentAt + this.#minIntervalMs - this.#now();
    if (wait > 0) await this.#sleep(wait);

    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#adapter.send(request);
      } catch (error) {
        const delay = this.#retryDelaysMs[attempt];
        if (delay === undefined) throw error;
        this.#log.warn({ err: error, attempt: attempt + 1, retryInMs: delay }, 'send failed');
        await this.#sleep(delay);
      } finally {
        this.#lastSentAt = this.#now();
      }
    }
  }
}
