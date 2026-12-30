import type {
  GauntletCompetitiveIdentityReport,
  GauntletCompetitiveManifest,
} from '@moxfield-companion/contracts';
import { sha256Hex, stableStringify } from '@moxfield-companion/domain';

/** Fingerprint a validated exact seat assignment, not a trial, draw or ranking cohort. */
export function computeGauntletCompetitiveIdentity(
  input: GauntletCompetitiveManifest,
): GauntletCompetitiveIdentityReport {
  const manifest = { ...input, seats: input.seats.toSorted((a, b) => a.seat - b.seat) };
  const namespace = 'competitive-match-v1';
  return {
    schemaVersion: 1,
    command: 'gauntlet-competitive-identity',
    ok: true,
    league: 'competitive',
    runnable: false,
    matchKey: `${namespace}:${sha256Hex(stableStringify({ namespace, manifest }))}`,
    manifest,
  };
}
