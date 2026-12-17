export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export function realClock(): Clock {
  return {
    now: () => Date.now(),
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * Global provider rate limiter (PLAN.md §7.2 step 4): spaces requests at
 * least `requestsPerMinute` apart and pauses everything while a Retry-After
 * from the provider is honored (PLAN.md §7.3).
 */
export class RateLimiter {
  private pausedUntil = 0;
  private lastAcquireAt: number | null = null;

  constructor(
    private readonly requestsPerMinute: number,
    private readonly clock: Clock,
  ) {
    if (requestsPerMinute <= 0) {
      throw new Error('requestsPerMinute must be positive');
    }
  }

  get minIntervalMs(): number {
    return 60_000 / this.requestsPerMinute;
  }

  pauseFor(seconds: number | null): void {
    if (seconds !== null && seconds > 0) {
      this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + seconds * 1000);
    }
  }

  get paused(): boolean {
    return this.pausedUntil > this.clock.now();
  }

  async acquire(): Promise<void> {
    const now = this.clock.now();
    let earliest = now;
    if (this.pausedUntil > now) {
      earliest = this.pausedUntil;
    }
    if (this.lastAcquireAt !== null) {
      earliest = Math.max(earliest, this.lastAcquireAt + this.minIntervalMs);
    }
    const wait = earliest - now;
    if (wait > 0) {
      await this.clock.sleep(wait);
    }
    this.lastAcquireAt = this.clock.now();
  }
}
