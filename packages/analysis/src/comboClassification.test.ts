import { describe, expect, it } from 'vitest';
import {
  comboFeatureTaxonomy,
  GAUNTLET_PILOT_TAXONOMY_VERSION,
  type ReadinessCandidateRecord,
} from '@moxfield-companion/contracts';
import { classifyVariantFeatures } from './comboClassification.js';

/**
 * VAL-QUAL-013: classification is deterministic, multilabel and ID-based.
 * Known resource/outcome feature IDs yield multiple categories; unknown IDs
 * and their display names stay visible; renaming display prose never alters
 * the ID-based mapping; reordered inputs give identical sorted output; and
 * the taxonomy version is stamped so mapping changes are explicit.
 */

function feature(featureId: number, name: string): ReadinessCandidateRecord['features'][number] {
  return { featureId, name, uncountable: false, status: 'S', quantity: 1 };
}

function candidate(overrides: Partial<ReadinessCandidateRecord>): ReadinessCandidateRecord {
  return {
    variantId: '100-1-2',
    comboId: '100',
    status: 'OK',
    matchState: 'complete',
    missing: [],
    possiblyInUnresolvedSlot: false,
    requiredCards: [],
    templates: [],
    features: [],
    ofIds: [],
    includesIds: [],
    manaNeeded: null,
    manaValueNeeded: null,
    prerequisites: [],
    description: '',
    sourceUrl: 'https://commanderspellbook.com/combo/100/',
    commanderLegal: true,
    identity: 'U',
    unverifiableCardCount: 0,
    warnings: [],
    ...overrides,
  };
}

describe('deterministic multilabel feature-ID classification (VAL-QUAL-013)', () => {
  it('maps a known outcome feature ID to several categories without a mechanism claim', () => {
    const classification = classifyVariantFeatures(
      candidate({ features: [feature(12, 'Infinite Mana')] }),
    );
    // Multilabel: one known ID yields both an outcome and a resource label.
    expect(classification.labels).toEqual([
      { id: 'O-INFINITE-MANA', kind: 'outcome' },
      { id: 'R-MANA', kind: 'resource' },
    ]);
    expect(classification.features[0]?.labels).toEqual([
      { id: 'O-INFINITE-MANA', kind: 'outcome' },
      { id: 'R-MANA', kind: 'resource' },
    ]);
    // No loop or payoff label may be derived from an outcome feature.
    for (const label of classification.labels) {
      expect(label.kind === 'loop' || label.kind === 'payoff').toBe(false);
    }
    expect(classification.unclassifiedFeatures).toEqual([]);
    expect(classification.taxonomyVersion).toBe(GAUNTLET_PILOT_TAXONOMY_VERSION);
  });

  it('labels a terminal outcome feature without proving terminal capability', () => {
    const classification = classifyVariantFeatures(
      candidate({ features: [feature(5, 'Win the game')] }),
    );
    expect(classification.labels).toEqual([{ id: 'O-GAME-WIN', kind: 'outcome' }]);
    // The label set stays independent of the mechanism vocabulary.
    expect(classification.labels.some((label) => label.id === 'L-MANA')).toBe(false);
    expect(classification.labels.some((label) => label.id === 'P-DAMAGE')).toBe(false);
  });

  it('unions labels across features into one sorted multilabel set', () => {
    const classification = classifyVariantFeatures(
      candidate({ features: [feature(12, 'Infinite Mana'), feature(5, 'Win the game')] }),
    );
    expect(classification.labels).toEqual([
      { id: 'O-GAME-WIN', kind: 'outcome' },
      { id: 'O-INFINITE-MANA', kind: 'outcome' },
      { id: 'R-MANA', kind: 'resource' },
    ]);
  });

  it('keys the mapping on the stable feature ID, never on display prose', () => {
    // Renaming the display text of a known ID must not alter the mapping.
    const renamed = classifyVariantFeatures(
      candidate({ features: [feature(12, 'Completely Renamed Mana Text')] }),
    );
    expect(renamed.labels).toEqual([
      { id: 'O-INFINITE-MANA', kind: 'outcome' },
      { id: 'R-MANA', kind: 'resource' },
    ]);
    // An unknown ID carrying familiar prose must NOT become known.
    const collision = classifyVariantFeatures(
      candidate({ features: [feature(9999, 'Infinite Mana')] }),
    );
    expect(collision.labels).toEqual([]);
    expect(collision.unclassifiedFeatures).toEqual([{ featureId: 9999, name: 'Infinite Mana' }]);
  });

  it('retains every unknown feature ID with its original display name', () => {
    const classification = classifyVariantFeatures(
      candidate({
        features: [
          feature(12, 'Infinite Mana'),
          feature(7, 'Infinite Storm Counts'),
          feature(4242, 'Uncountable Something'),
        ],
      }),
    );
    expect(classification.unclassifiedFeatures).toEqual([
      { featureId: 7, name: 'Infinite Storm Counts' },
      { featureId: 4242, name: 'Uncountable Something' },
    ]);
    expect(classification.features.map((entry) => entry.featureId)).toEqual([7, 12, 4242]);
  });

  it('gives identical sorted output for reordered input features', () => {
    const ordered = classifyVariantFeatures(
      candidate({
        variantId: '200-3',
        comboId: '200',
        features: [feature(12, 'Infinite Mana'), feature(5, 'Win the game'), feature(7, 'X')],
      }),
    );
    const shuffled = classifyVariantFeatures(
      candidate({
        variantId: '200-3',
        comboId: '200',
        features: [feature(7, 'X'), feature(5, 'Win the game'), feature(12, 'Infinite Mana')],
      }),
    );
    expect(shuffled).toEqual(ordered);
    // The per-feature list itself is sorted by stable keys, not input order.
    expect(ordered.features.map((entry) => entry.featureId)).toEqual([5, 7, 12]);
  });

  it('stamps the shipped taxonomy version and keeps the table internally consistent', () => {
    const taxonomy = comboFeatureTaxonomy();
    expect(taxonomy.version).toBe(GAUNTLET_PILOT_TAXONOMY_VERSION);
    expect(taxonomy.labels.length).toBeGreaterThan(0);
    for (const mapping of taxonomy.featureMappings) {
      for (const labelId of mapping.labels) {
        expect(taxonomy.labels.some((label) => label.id === labelId)).toBe(true);
      }
    }
  });
});
