import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rulesetFileSchema, type RulesetFile } from '@moxfield-companion/contracts';
import type { AuditedCard, AuditDeckInput } from './audit.js';
import { estimateDeckBracket } from './bracket.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULESET_2026 = 'commander-2026-12-14';

const loadedRulesets = new Map<string, RulesetFile>();
function loadRuleset(id: string): RulesetFile {
  let ruleset = loadedRulesets.get(id);
  if (!ruleset) {
    const file = `${REPO_ROOT}/rulesets/${id}.json`;
    ruleset = rulesetFileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    loadedRulesets.set(id, ruleset);
  }
  return ruleset;
}

let oracleCounter = 0;
function card(overrides: Partial<AuditedCard> & { name: string }): AuditedCard {
  oracleCounter += 1;
  return {
    board: 'mainboard',
    quantity: 1,
    rawName: overrides.name,
    oracleId: `o0000000-0000-4000-8000-${String(oracleCounter).padStart(12, '0')}`,
    colorIdentity: [],
    typeLine: 'Creature — Test',
    layout: 'normal',
    oracleText: '',
    faces: [],
    ...overrides,
  };
}

/** A card carrying the ruleset's real Oracle ID for that name. */
function namedCard(
  ruleset: RulesetFile,
  name: string,
  board: AuditedCard['board'] = 'mainboard',
): AuditedCard {
  const entry = ruleset.gameChangers.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`test error: "${name}" is not a Game Changer in ${ruleset.id}`);
  return card({ name, oracleId: entry.oracleId, board });
}

const BASIC_FOREST = card({ name: 'Forest', typeLine: 'Basic Land — Forest' });

/** Commander + main cards, padded with basic Forests to exactly 100 cards. */
function fullDeck(commanderCard: AuditedCard, main: AuditedCard[]): AuditedCard[] {
  const cards = [commanderCard, ...main];
  let count = cards.reduce((sum, c) => sum + c.quantity, 0);
  while (count < 100) {
    cards.push(BASIC_FOREST);
    count += 1;
  }
  return cards;
}

function deckInput(cards: AuditedCard[]): AuditDeckInput {
  return {
    deckId: 'deck-1',
    deckName: 'Test Deck',
    format: 'commander',
    revisionId: 'rev-1',
    revisionObservedAt: '2026-12-17T00:00:00.000Z',
    declaredBracket: null,
    sourceBracketEstimate: null,
    cards,
  };
}

const VANILLA_COMMANDER = card({
  name: 'Vanilla Commander',
  board: 'commanders',
  typeLine: 'Legendary Creature — Test',
});

describe('estimateDeckBracket', () => {
  it('places a deck with no Game Changers at bracket 1 (violates no numeric rules)', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const estimate = estimateDeckBracket(deckInput(fullDeck(VANILLA_COMMANDER, [])), ruleset);
    expect(estimate.bracket).toBe(1);
    expect(estimate.highestViolated).toBe(0);
  });

  it('places a deck with two Game Changers at bracket 3', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(VANILLA_COMMANDER, [
          namedCard(ruleset, 'Cyclonic Rift'),
          namedCard(ruleset, 'Farewell'),
        ]),
      ),
      ruleset,
    );
    // Violates brackets 1-2 (0 Game Changers), passes bracket 3 (max 3).
    expect(estimate.bracket).toBe(3);
    expect(estimate.highestViolated).toBe(2);
    expect(estimate.reasons[0]).toContain('bracket 2');
  });

  it('places a deck with five Game Changers at bracket 4', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(VANILLA_COMMANDER, [
          namedCard(ruleset, 'Cyclonic Rift'),
          namedCard(ruleset, 'Farewell'),
          namedCard(ruleset, 'Aura Shards'),
          namedCard(ruleset, 'Drannith Magistrate'),
          namedCard(ruleset, 'Fierce Guardianship'),
        ]),
      ),
      ruleset,
    );
    expect(estimate.bracket).toBe(4);
    expect(estimate.highestViolated).toBe(3);
  });

  it('places a deck exceeding the bracket 4 Game Changer cap at bracket 5', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const gcs = [
      'Cyclonic Rift',
      'Farewell',
      'Aura Shards',
      'Drannith Magistrate',
      'Fierce Guardianship',
      'Crop Rotation',
      'Demonic Tutor',
    ];
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(
          VANILLA_COMMANDER,
          gcs.map((name) => namedCard(ruleset, name)),
        ),
      ),
      ruleset,
    );
    expect(estimate.bracket).toBe(5);
    expect(estimate.highestViolated).toBe(4);
  });

  it('places a deck with four permanent fast mana Game Changers at bracket 5', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(VANILLA_COMMANDER, [
          namedCard(ruleset, 'Ancient Tomb'),
          namedCard(ruleset, 'Chrome Mox'),
          namedCard(ruleset, 'Grim Monolith'),
          namedCard(ruleset, "Gaea's Cradle"),
        ]),
      ),
      ruleset,
    );
    // Bracket 4 allows at most 3 permanent fast mana Game Changers.
    expect(estimate.bracket).toBe(5);
    expect(estimate.reasons.join(' ')).toMatch(/fast mana|bracket 4/i);
  });

  it('places a mass land denial deck at bracket 5 (barred through bracket 4)', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const armageddon = ruleset.playPatterns.massLandDenial.find(
      (entry) => entry.name === 'Armageddon',
    );
    if (!armageddon) throw new Error('test error: Armageddon missing from MLD patterns');
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(VANILLA_COMMANDER, [card({ name: 'Armageddon', oracleId: armageddon.oracleId })]),
      ),
      ruleset,
    );
    expect(estimate.bracket).toBe(5);
  });

  it('returns null when the numeric audit cannot be completed', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const estimate = estimateDeckBracket(
      deckInput(
        fullDeck(VANILLA_COMMANDER, [card({ name: 'Definitely Not A Real Card', oracleId: null })]),
      ),
      ruleset,
    );
    expect(estimate.bracket).toBeNull();
  });
});
