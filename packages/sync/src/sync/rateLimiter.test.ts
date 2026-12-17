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
