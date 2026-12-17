import { describe, expect, it } from 'vitest';
import { RateLimiter, realClock, type Clock } from './rateLimiter.js';

function fakeClock(): Clock & { time: number; slept: number[] } {
  const state = { time: 0, slept: [] as number[] };
  return {
    get time() {
      return state.time;
    },
    get slept() {
      return state.slept;
    },
    now: () => state.time,
    sleep: async (ms: number) => {
      state.slept.push(ms);
      state.time += ms;
    },
  };
}

describe('RateLimiter', () => {
  it('spaces requests at least 60s/rpm apart', async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(120, clock); // 500 ms spacing
    await limiter.acquire();
    expect(clock.slept).toEqual([]); // first request is immediate
    await limiter.acquire();
    expect(clock.slept).toEqual([500]);
    await limiter.acquire();
    expect(clock.slept).toEqual([500, 500]);
  });

  it('honors Retry-After pauses across acquires', async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(600, clock); // 100 ms spacing
    limiter.pauseFor(30);
    await limiter.acquire();
    expect(clock.slept).toEqual([30_000]);
    // After the pause, spacing resumes relative to the last acquire.
    await limiter.acquire();
    expect(clock.slept).toEqual([30_000, 100]);
  });

  it('enforces the provider ceiling floor over a faster configured rate', async () => {
    const clock = fakeClock();
    // Configured 600 rpm (100 ms spacing), but the provider floor is 1 rps.
    const limiter = new RateLimiter(600, clock, 1000);
    expect(limiter.minIntervalMs).toBe(1000);
    await limiter.acquire();
    await limiter.acquire();
    expect(clock.slept).toEqual([1000]);
    // A slower configured rate still wins over the floor.
    const slower = new RateLimiter(12, clock, 1000);
    expect(slower.minIntervalMs).toBe(5000);
  });

  it('rejects a negative floor', () => {
    const clock = fakeClock();
    expect(() => new RateLimiter(12, clock, -1)).toThrow('minIntervalFloorMs must not be negative');
  });

  it('reports paused state and rejects non-positive rates', () => {
    const clock = fakeClock();
    const limiter = new RateLimiter(60, clock);
    expect(limiter.paused).toBe(false);
    limiter.pauseFor(5);
    expect(limiter.paused).toBe(true);
    expect(() => new RateLimiter(0, clock)).toThrow();
  });

  it('exposes the real clock without test hooks', () => {
    expect(typeof realClock().now()).toBe('number');
  });
});
