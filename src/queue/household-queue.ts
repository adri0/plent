// Runs work per household strictly in order (one promise chain each), with at most
// `concurrency` jobs running across all households at once.

export class HouseholdQueue<T> {
  readonly #run: (householdId: string, job: T) => Promise<void>;
  readonly #concurrency: number;
  readonly #chains = new Map<string, Promise<void>>();
  readonly #waiting: (() => void)[] = [];
  #running = 0;
  #pending = 0;
  #idleWaiters: (() => void)[] = [];

  constructor(run: (householdId: string, job: T) => Promise<void>, concurrency = 3) {
    if (concurrency < 1) throw new Error('concurrency must be at least 1');
    this.#run = run;
    this.#concurrency = concurrency;
  }

  // Jobs queued or running.
  get size(): number {
    return this.#pending;
  }

  // Queues a job behind the household's earlier ones. A failing job doesn't stop the next:
  // `run` is expected to record its own failures.
  push(householdId: string, job: T): void {
    this.#pending++;
    const previous = this.#chains.get(householdId) ?? Promise.resolve();
    const next = previous
      .then(() => this.#withSlot(() => this.#run(householdId, job)))
      .catch(() => undefined)
      .finally(() => {
        this.#pending--;
        if (this.#chains.get(householdId) === next) this.#chains.delete(householdId);
        if (this.#pending === 0) {
          const waiters = this.#idleWaiters;
          this.#idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    this.#chains.set(householdId, next);
  }

  // Resolves when nothing is queued or running.
  idle(): Promise<void> {
    if (this.#pending === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  // A finished job hands its slot straight to the next waiter, so a job queued meanwhile
  // can't slip past the limit.
  async #withSlot(fn: () => Promise<void>): Promise<void> {
    if (this.#running >= this.#concurrency) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#running++;
    }
    try {
      await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) this.#running--;
      else next();
    }
  }
}
