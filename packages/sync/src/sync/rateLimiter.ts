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
 * from the provider is honored (PLAN.md §7.3). `minIntervalFloorMs` enforces
 * a provider-stated ceiling no matter how the caller configured the rate:
 * spacing is never shorter than the floor (Moxfield support, 2026-12-17:
 * at most 1 request/second; violations risk IP ban and user-agent
 * revocation).
 */
export class RateLimiter {
  private pausedUntil = 0;
  private lastAcquireAt: number | null = null;

  constructor(
    private readonly requestsPerMinute: number,
    private readonly clock: Clock,
    private readonly minIntervalFloorMs = 0,
  ) {
    if (requestsPerMinute <= 0) {
      throw new Error('requestsPerMinute must be positive');
    }
    if (minIntervalFloorMs < 0) {
      throw new Error('minIntervalFloorMs must not be negative');
    }
  }

  get minIntervalMs(): number {
    return Math.max(60_000 / this.requestsPerMinute, this.minIntervalFloorMs);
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
