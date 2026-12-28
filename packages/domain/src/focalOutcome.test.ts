import { describe, expect, it } from 'vitest';
import {
  classifyFocalResult,
  isNaturalSourceRecord,
  resolveRecordedFocalSeat,
} from './focalOutcome.js';

const FOUR_SEATS = [
  { deckId: 'focal' },
  { deckId: 'aggro' },
  { deckId: 'control' },
  { deckId: 'combo' },
];

describe('classifyFocalResult', () => {
  it('classifies all 16 focal-seat/winner-seat combinations to 4 wins and 12 losses', () => {
    let wins = 0;
    let losses = 0;
    for (let focalSeat = 1; focalSeat <= 4; focalSeat++) {
      for (let winnerSeat = 1; winnerSeat <= 4; winnerSeat++) {
        const result = classifyFocalResult({
          outcome: 'win',
          focalOutcome: null,
          winnerSeat,
          focalSeat,
        });
        if (result === 'win') wins += 1;
        else if (result === 'loss') losses += 1;
        // Every combination resolves to exactly one natural class; no
        // combination may fall into the conservative error bucket.
        expect(['win', 'loss']).toContain(result);
        expect(result === 'win').toBe(winnerSeat === focalSeat);
      }
    }
    expect(wins).toBe(4);
    expect(losses).toBe(12);
  });

  it('keeps natural draw, recorded error and censoring out of natural W/L', () => {
    const draw = classifyFocalResult({
      outcome: 'draw',
      focalOutcome: null,
      winnerSeat: null,
      focalSeat: 2,
    });
    const recordedError = classifyFocalResult({
      outcome: 'error',
      focalOutcome: null,
      winnerSeat: null,
      focalSeat: 2,
    });
    // Watchdog and engine-clock censoring share the timeout tally class and
    // never collapse into a natural result or an error.
    const watchdog = classifyFocalResult({
      outcome: 'timeout',
      focalOutcome: 'timeout',
      winnerSeat: null,
      focalSeat: 2,
    });
    const engineClock = classifyFocalResult({
      outcome: 'timeout',
      focalOutcome: 'timeout',
      winnerSeat: null,
      focalSeat: 3,
    });
    expect(new Set([draw, recordedError, watchdog, engineClock])).toEqual(
      new Set(['draw', 'error', 'timeout']),
    );
    expect([draw, recordedError, watchdog, engineClock]).toEqual([
      'draw',
      'error',
      'timeout',
      'timeout',
    ]);
  });

  it('keeps a defensive raw global loss an error under existing ledger semantics', () => {
    expect(
      classifyFocalResult({ outcome: 'loss', focalOutcome: 'loss', winnerSeat: 1, focalSeat: 1 }),
    ).toBe('error');
    expect(
      classifyFocalResult({
        outcome: 'loss',
        focalOutcome: null,
        winnerSeat: null,
        focalSeat: null,
      }),
    ).toBe('error');
  });

  it('keeps recorded censoring provenance out of natural outcomes (VAL-ACC-003)', () => {
    // A recorded watchdog/engine-clock end reason is censoring even when a
    // producer (or legacy parser) also recorded a natural-looking outcome:
    // it must never enter the natural win/loss/draw record.
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
        endReason: 'engine_clock',
      }),
    ).toBe('timeout');
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: null,
        winnerSeat: 2,
        focalSeat: 1,
        endReason: 'adapter_watchdog',
      }),
    ).toBe('timeout');
    expect(
      classifyFocalResult({
        outcome: 'draw',
        focalOutcome: null,
        winnerSeat: null,
        focalSeat: 1,
        endReason: 'engine_clock',
      }),
    ).toBe('timeout');
    // The effective legacy suspect flag documents the same forced clock
    // ending for rows whose era recorded no end reason: censoring, not a
    // natural completion, and never an invented end reason.
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
        qualityFlags: 'legacy_pilot,suspect_engine_clock',
      }),
    ).toBe('timeout');
    // Any other non-natural recorded end (engine crash, unknown) cannot be
    // a natural completion either.
    expect(
      classifyFocalResult({
        outcome: 'draw',
        focalOutcome: null,
        winnerSeat: null,
        focalSeat: 1,
        endReason: 'engine_crash',
      }),
    ).toBe('error');
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: null,
        winnerSeat: 1,
        focalSeat: 1,
        endReason: 'unknown',
      }),
    ).toBe('error');
  });

  it('classifies natural and legacy rows exactly as before end reasons existed', () => {
    // Recorded natural end reasons and absent (legacy) provenance keep the
    // documented classification: the new inputs only tighten corrupt or
    // defensive shapes, never rewrite recorded natural outcomes.
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
        endReason: 'natural',
      }),
    ).toBe('win');
    expect(
      classifyFocalResult({
        outcome: 'win',
        focalOutcome: null,
        winnerSeat: 3,
        focalSeat: 1,
        endReason: null,
        qualityFlags: 'legacy_pilot',
      }),
    ).toBe('loss');
    expect(
      classifyFocalResult({
        outcome: 'timeout',
        focalOutcome: 'timeout',
        winnerSeat: null,
        focalSeat: 2,
        endReason: null,
        qualityFlags: 'legacy_pilot,suspect_engine_clock',
      }),
    ).toBe('timeout');
  });

  it('treats the recorded focal outcome as authoritative on global wins', () => {
    expect(
      classifyFocalResult({ outcome: 'win', focalOutcome: 'loss', winnerSeat: 2, focalSeat: 2 }),
    ).toBe('loss');
    expect(
      classifyFocalResult({ outcome: 'win', focalOutcome: 'win', winnerSeat: 3, focalSeat: 1 }),
    ).toBe('win');
  });

  it('never turns unprovable winner/focal provenance into a natural loss', () => {
    // Global win with no winner seat and no recorded focal outcome.
    expect(
      classifyFocalResult({ outcome: 'win', focalOutcome: null, winnerSeat: null, focalSeat: 2 }),
    ).toBe('error');
    // Global win whose focal seat is unknown (legacy mirror row).
    expect(
      classifyFocalResult({ outcome: 'win', focalOutcome: null, winnerSeat: 2, focalSeat: null }),
    ).toBe('error');
    // Global win with a nonsensical recorded focal seat.
    expect(
      classifyFocalResult({ outcome: 'win', focalOutcome: null, winnerSeat: 2, focalSeat: 0 }),
    ).toBe('error');
    // Unrecognized raw outcome value.
    expect(
      classifyFocalResult({ outcome: '', focalOutcome: null, winnerSeat: 1, focalSeat: 1 }),
    ).toBe('error');
  });
});

describe('resolveRecordedFocalSeat', () => {
  it('prefers the recorded seat when it names a seat of the recorded pod', () => {
    expect(resolveRecordedFocalSeat(3, 'focal', FOUR_SEATS)).toBe(3);
  });

  it('rejects recorded seats outside the recorded pod instead of guessing', () => {
    expect(resolveRecordedFocalSeat(9, 'focal', FOUR_SEATS)).toBe(null);
  });

  it('treats a zero recorded seat as absent and derives from unique occupancy', () => {
    expect(resolveRecordedFocalSeat(0, 'focal', FOUR_SEATS)).toBe(1);
  });

  it('derives the seat when the focal deck occupies exactly one seat', () => {
    expect(resolveRecordedFocalSeat(null, 'combo', FOUR_SEATS)).toBe(4);
  });

  it('refuses ambiguous mirror occupancy without a recorded seat', () => {
    const mirrorSeats = [
      { deckId: 'mirror' },
      { deckId: 'focal' },
      { deckId: 'mirror' },
      { deckId: 'mirror' },
    ];
    expect(resolveRecordedFocalSeat(null, 'mirror', mirrorSeats)).toBe(null);
    // A recorded seat resolves the same mirror pod safely.
    expect(resolveRecordedFocalSeat(2, 'mirror', mirrorSeats)).toBe(2);
  });

  it('returns null when the focal deck is absent from the seat table', () => {
    expect(resolveRecordedFocalSeat(null, 'ghost', FOUR_SEATS)).toBe(null);
    expect(resolveRecordedFocalSeat(null, 'focal', [])).toBe(null);
  });
});

describe('isNaturalSourceRecord', () => {
  it('accepts natural and unrecorded-era win/draw sources regardless of seats', () => {
    expect(isNaturalSourceRecord({ outcome: 'win', endReason: 'natural' })).toBe(true);
    expect(isNaturalSourceRecord({ outcome: 'draw', endReason: 'natural' })).toBe(true);
    // Eras that recorded no end reason (absent or null provenance) keep
    // their established natural attribution.
    expect(isNaturalSourceRecord({ outcome: 'win' })).toBe(true);
    expect(isNaturalSourceRecord({ outcome: 'draw', endReason: null })).toBe(true);
  });

  it('rejects recorded clock/watchdog censoring and the effective suspect flag', () => {
    expect(isNaturalSourceRecord({ outcome: 'win', endReason: 'engine_clock' })).toBe(false);
    expect(isNaturalSourceRecord({ outcome: 'win', endReason: 'adapter_watchdog' })).toBe(false);
    expect(
      isNaturalSourceRecord({ outcome: 'draw', qualityFlags: 'legacy_pilot,suspect_engine_clock' }),
    ).toBe(false);
    // The flag disqualifies even an explicitly natural-looking ending.
    expect(
      isNaturalSourceRecord({
        outcome: 'win',
        endReason: 'natural',
        qualityFlags: 'suspect_engine_clock',
      }),
    ).toBe(false);
  });

  it('rejects other non-natural endings and non-natural raw outcome classes', () => {
    expect(isNaturalSourceRecord({ outcome: 'win', endReason: 'engine_crash' })).toBe(false);
    expect(isNaturalSourceRecord({ outcome: 'draw', endReason: 'unknown' })).toBe(false);
    // Raw timeout/error/loss records are never natural sources; raw global
    // loss is the recorded-error class under the existing ledger semantics.
    expect(isNaturalSourceRecord({ outcome: 'timeout', endReason: 'natural' })).toBe(false);
    expect(isNaturalSourceRecord({ outcome: 'error', endReason: 'natural' })).toBe(false);
    expect(isNaturalSourceRecord({ outcome: 'loss' })).toBe(false);
  });
});
