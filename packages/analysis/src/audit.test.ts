import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  auditReportSchema,
  rulesetFileSchema,
  type RulesetFile,
} from '@moxfield-companion/contracts';
import { auditDeck, type AuditedCard, type AuditDeckInput } from './audit.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULESET_2026 = 'commander-2026-12-14';
const RULESET_FEB = 'commander-2026-02-09';

const loadedRulesets = new Map<string, RulesetFile>();
function loadRuleset(id: string): RulesetFile {
  let ruleset = loadedRulesets.get(id);
  if (!ruleset) {
    const file = `${REPO_ROOT}/rulesets/${id}.json`;
    // Round-trip through the contract schema so the engine is tested against
    // exactly what the loader produces.
    ruleset = rulesetFileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    loadedRulesets.set(id, ruleset);
  }
  return ruleset;
}

let oracleCounter = 0;
/** Card fixture overrides; `name`/`rawName` are excluded so the spread can
 * never null out the fields `card()` derives from the name. */
type CardOverrides = Omit<Partial<AuditedCard>, 'name' | 'rawName'> & {
  name: string;
  rawName?: string;
};

function card(overrides: CardOverrides): AuditedCard {
  oracleCounter += 1;
  const { rawName, name, ...rest } = overrides;
  return {
    board: 'mainboard',
    quantity: 1,
    rawName: rawName ?? name,
    name,
    oracleId: `o0000000-0000-4000-8000-${String(oracleCounter).padStart(12, '0')}`,
    colorIdentity: [],
    typeLine: 'Creature — Test',
    layout: 'normal',
    oracleText: '',
    faces: [],
    ...rest,
  };
}

/**
 * A card carrying the ruleset's real Oracle ID for that name — required for
 * Game Changer, ban, exception and pattern matching against committed data.
 */
function namedCard(
  ruleset: RulesetFile,
  name: string,
  overrides: Omit<Partial<AuditedCard>, 'name' | 'rawName' | 'oracleId'> & {
    rawName?: string;
  } = {},
): AuditedCard {
  const entries = [
    ...ruleset.gameChangers,
    ...ruleset.banned,
    ...ruleset.companionOnlyBans,
    ...ruleset.quantityExceptions,
    ...ruleset.playPatterns.extraTurns,
    ...ruleset.playPatterns.massLandDenial,
    ...ruleset.playPatterns.twoCardCombos.flatMap((combo) => combo.cards),
  ];
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`test error: "${name}" has no entry in ${ruleset.id}`);
  const built = card({ name, ...overrides });
  built.oracleId = entry.oracleId;
  return built;
}

/** First element of a list the test just asserted is non-empty. */
function firstOf<T>(items: readonly T[]): T {
  const first = items[0];
  if (first === undefined) throw new Error('test error: expected a non-empty list');
  return first;
}

const BASIC_FOREST = card({ name: 'Forest', typeLine: 'Basic Land — Forest' });
const BASIC_ISLAND = card({ name: 'Island', typeLine: 'Basic Land — Island' });

/** Commander + main cards, padded with basic Forests to exactly 100 cards. */
function fullDeck(commander: AuditedCard, main: AuditedCard[]): AuditedCard[] {
  const cards = [commander, ...main];
  let count = cards.reduce((sum, c) => sum + c.quantity, 0);
  while (count < 100) {
    cards.push(BASIC_FOREST);
    count += 1;
  }
  return cards;
}

function commander(overrides: Partial<AuditedCard> & { name: string }): AuditedCard {
  return card({
    colorIdentity: ['U'],
    typeLine: 'Legendary Creature — Test',
    board: 'commanders',
    ...overrides,
  });
}

function runAudit(
  cards: AuditedCard[],
  rulesetId: string,
  overrides: {
    bracket?: number | null;
    declaredBracket?: number | null;
    format?: string | null;
  } = {},
) {
  const deck: AuditDeckInput = {
    deckId: 'deck-1',
    deckName: 'Test Deck',
    format: overrides.format === undefined ? 'commander' : overrides.format,
    revisionId: 'rev-1',
    revisionObservedAt: '2026-12-17T00:00:00.000Z',
    declaredBracket: overrides.declaredBracket ?? null,
    sourceBracketEstimate: null,
    cards,
  };
  const ruleset = loadRuleset(rulesetId);
  const result = auditDeck(deck, ruleset, {
    bracket: overrides.bracket ?? null,
    catalogVersion: 'catalog:test:1',
    rulesetId: ruleset.id,
    rulesetEffectiveDate: ruleset.effectiveDate,
    rulesetStatus: ruleset.status,
    rulesetDigest: ruleset.digest,
  });
  // Every engine result must satisfy the wire contract.
  auditReportSchema.parse({ schemaVersion: 1, command: 'audit', ...result });
  return result;
}

const ATRAXA_NAME = 'Atraxa, Grand Unifier';

function atraxa(): AuditedCard {
  return commander({
    name: ATRAXA_NAME,
    colorIdentity: ['W', 'U', 'B', 'R', 'G'],
    typeLine: 'Legendary Creature — Phyrexian Angel',
  });
}

describe('auditDeck (regression cases from PLAN.md §16.2)', () => {
  it('D01: 99 mainboard cards plus one commander pass the 100-card size check', () => {
    const main = Array.from({ length: 99 }, (_, i) => card({ name: `Filler ${i}` }));
    const result = runAudit([atraxa(), ...main], RULESET_2026, { bracket: 4 });
    expect(result.deckSize).toEqual({ count: 100, expected: 100, outcome: 'pass' });
    expect(result.formatLegality).toBe('pass');
    expect(result.ok).toBe(true);
  });

  it('Legendary Spacecraft and Vehicle commanders are legal (2025 rules update)', () => {
    // Hearthhull, the Worldseed — Legendary Artifact — Spacecraft — is the
    // Edge of Eternities Commander precon face card; the 2025 rules update
    // allows Legendary Vehicles and Spacecraft from the command zone.
    const hearthhull = commander({
      name: 'Hearthhull, the Worldseed',
      colorIdentity: ['B', 'R', 'G'],
      typeLine: 'Legendary Artifact — Spacecraft',
      oracleText: 'Station (…)',
    });
    const skysovereign = commander({
      name: 'Skysovereign, Consortium Flagship',
      colorIdentity: ['R'],
      typeLine: 'Legendary Artifact — Vehicle',
    });
    const main = Array.from({ length: 99 }, (_, i) => card({ name: `Filler ${i}` }));
    for (const commanderCard of [hearthhull, skysovereign]) {
      const result = runAudit([commanderCard, ...main], RULESET_2026, { bracket: 4 });
      expect(result.commanders[0]?.issues).toEqual([]);
      expect(result.ok).toBe(true);
    }
    // The exceptions stay narrow: a non-legendary Vehicle and a plain
    // Legendary Artifact (no creature/Vehicle/Spacecraft type) remain
    // illegal commanders.
    for (const illegal of [
      commander({
        name: 'Smugglers Copter',
        typeLine: 'Vehicle',
      }),
      commander({
        name: 'Legendary Do-nothing',
        typeLine: 'Legendary Artifact — Equipment',
      }),
    ]) {
      const result = runAudit([illegal, ...main], RULESET_2026, { bracket: 4 });
      expect(result.ok).toBe(false);
      expect(result.commanders[0]?.issues[0]?.code).toBe('invalid_commander');
    }
  });

  it('D03: regular and extended-art printings of one Oracle ID are flagged as duplicates', () => {
    const explorer = card({ name: 'Icetill Explorer', colorIdentity: ['U', 'G'] });
    const explorerExtended = card({
      name: 'Icetill Explorer',
      colorIdentity: ['U', 'G'],
      oracleId: explorer.oracleId,
    });
    const result = runAudit(fullDeck(atraxa(), [explorer, explorerExtended]), RULESET_2026, {
      bracket: 4,
    });
    expect(result.singletonViolations).toHaveLength(1);
    expect(firstOf(result.singletonViolations).code).toBe('singleton_quantity');
    expect(firstOf(result.singletonViolations).cards.map((c) => c.rawName)).toEqual([
      'Icetill Explorer',
      'Icetill Explorer',
    ]);
    expect(result.ok).toBe(false);
  });

  it('D04: five basic Forests are allowed and correctly counted', () => {
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['G'] });
    const forests = Array.from({ length: 5 }, () =>
      card({ name: 'Forest', typeLine: 'Basic Land — Forest' }),
    );
    const filler = Array.from({ length: 94 }, () => card({ name: 'Filler' }));
    const result = runAudit([commanderCard, ...forests, ...filler], RULESET_2026, { bracket: 1 });
    expect(result.singletonViolations).toHaveLength(0);
    expect(result.deckSize.outcome).toBe('pass');
  });

  it('D06: sideboard cards do not fill a short main deck', () => {
    const commanderCard = commander({ name: 'Test Commander' });
    const main = Array.from({ length: 97 }, () => card({ name: 'Filler' }));
    const sideboard = Array.from({ length: 2 }, () =>
      card({ name: 'Sideboard Card', board: 'sideboard' }),
    );
    const result = runAudit([commanderCard, ...main, ...sideboard], RULESET_2026, { bracket: 4 });
    expect(result.deckSize).toEqual({ count: 98, expected: 100, outcome: 'fail' });
    expect(result.ok).toBe(false);
  });

  it('D07: an MDFC with a land reverse face is one slot, with the land reported separately', () => {
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['W'] });
    const mdfc = card({
      name: "Emeria's Call // Emeria, Shattered Skyclaw",
      typeLine: 'Sorcery // Land',
      colorIdentity: ['W'],
      faces: [
        { name: "Emeria's Call", oracleId: null, colorIdentity: ['W'], typeLine: 'Sorcery' },
        { name: 'Emeria, Shattered Skyclaw', oracleId: null, colorIdentity: [], typeLine: 'Land' },
      ],
    });
    const main = [mdfc, ...Array.from({ length: 98 }, () => card({ name: 'Filler' }))];
    const result = runAudit([commanderCard, ...main], RULESET_2026, { bracket: 2 });
    expect(result.deckSize).toEqual({ count: 100, expected: 100, outcome: 'pass' });
    expect(result.singletonViolations).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes('optional land faces'))).toBe(true);
    expect(result.warnings.some((w) => w.includes("Emeria's Call"))).toBe(true);
  });

  it('D09: two commanders without compatible partner mechanics produce a specific violation', () => {
    const kiki = commander({
      name: 'Kiki-Jiki, Mirror Breaker',
      colorIdentity: ['R'],
      oracleText: 'Haste\nPartner with Deceiver Exarch',
    });
    const thrasios = commander({
      name: 'Thrasios, Triton Hero',
      colorIdentity: ['U', 'G'],
      oracleText: 'Partner (You can have two commanders if both have partner.)',
    });
    const filler = Array.from({ length: 98 }, () => card({ name: 'Filler' }));
    const result = runAudit([kiki, thrasios, ...filler], RULESET_2026, { bracket: 4 });
    const flatIssues = result.commanders.flatMap((c) => c.issues.map((i) => i.code));
    expect(flatIssues).toContain('invalid_partner');
    expect(result.ok).toBe(false);
  });

  it('D09: a valid plain-partner pair passes commander checks', () => {
    const thrasios = commander({
      name: 'Thrasios, Triton Hero',
      colorIdentity: ['U', 'G'],
      oracleText: 'Partner (You can have two commanders if both have partner.)',
    });
    const silas = commander({
      name: 'Silas Renn, Seeker Adept',
      colorIdentity: ['U', 'B'],
      oracleText: 'Deathtouch\nPartner (You can have two commanders if both have partner.)',
    });
    const filler = Array.from({ length: 98 }, () => card({ name: 'Filler' }));
    const result = runAudit([thrasios, silas, ...filler], RULESET_2026, { bracket: 3 });
    expect(result.commanders.every((c) => c.issues.length === 0)).toBe(true);
    expect(result.colorIdentity.colors).toEqual(['B', 'G', 'U']);
  });

  it('D09: an off-color card is reported with card colors and deck identity', () => {
    const thrasios = commander({
      name: 'Thrasios, Triton Hero',
      colorIdentity: ['U', 'G'],
      oracleText: 'Partner',
    });
    const menace = card({ name: 'Off-Color Menace', colorIdentity: ['R', 'G', 'B'] });
    const result = runAudit(fullDeck(thrasios, [menace]), RULESET_2026, { bracket: 4 });
    expect(result.colorIdentity.colors).toEqual(['G', 'U']);
    expect(result.colorIdentity.violations).toHaveLength(1);
    expect(firstOf(result.colorIdentity.violations).cardColors).toEqual(['B', 'G', 'R']);
    expect(firstOf(result.colorIdentity.violations).card.name).toBe('Off-Color Menace');
    expect(result.ok).toBe(false);
  });

  it('D10: an unknown card keeps the audit incomplete and never passes', () => {
    const commanderCard = commander({ name: 'Test Commander' });
    const unknown = card({ name: 'Brand New Card 2027', oracleId: null });
    const result = runAudit(fullDeck(commanderCard, [unknown]), RULESET_2026, { bracket: 4 });
    expect(result.auditComplete).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.confidence).toBe('partial');
    expect(result.unresolvedCards).toEqual([
      { rawName: 'Brand New Card 2027', quantity: 1, board: 'mainboard' },
    ]);
    expect(result.numericBracketFit.outcome).toBe('unknown');
    expect(result.playPatternReview).toBe('unknown');
  });

  it('D11: the reviewed Relentless Rats exception applies; unreviewed duplicates still fail', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['B'] });
    const rats = Array.from({ length: 5 }, () => namedCard(ruleset, 'Relentless Rats'));
    const filler = Array.from({ length: 94 }, () => card({ name: 'Filler' }));
    const okResult = runAudit([commanderCard, ...rats, ...filler], RULESET_2026, { bracket: 3 });
    expect(okResult.singletonViolations).toHaveLength(0);

    // Seven Dwarves' reviewed rule allows "up to seven", so eight fail.
    const dwarves = Array.from({ length: 8 }, () =>
      namedCard(ruleset, 'Seven Dwarves', { colorIdentity: [] }),
    );
    const filler2 = Array.from({ length: 91 }, () => card({ name: 'Filler' }));
    const cappedResult = runAudit(
      [commander({ name: 'Test Commander' }), ...dwarves, ...filler2],
      RULESET_2026,
      { bracket: 3 },
    );
    expect(cappedResult.singletonViolations).toHaveLength(1);
    expect(firstOf(cappedResult.singletonViolations).message).toContain('at most 7');

    // An unreviewed card type gets no exception: two copies fail. The two
    // slots share one identity (as two printings of the same card would).
    const copy = card({ name: 'Mysterious Copy' });
    const unreviewed = [copy, { ...copy }];
    const filler3 = Array.from({ length: 97 }, () => card({ name: 'Filler' }));
    const strictResult = runAudit(
      [commander({ name: 'Test Commander' }), ...unreviewed, ...filler3],
      RULESET_2026,
      { bracket: 3 },
    );
    expect(strictResult.singletonViolations).toHaveLength(1);
  });

  it('R01: seven Game Changers in Bracket 4 fail the numeric cap with the offending list', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const gcSeven = [
      'Demonic Tutor',
      'Vampiric Tutor',
      'Mystical Tutor',
      'Enlightened Tutor',
      'Worldly Tutor',
      'Gamble',
      'Intuition',
    ].map((name) => namedCard(ruleset, name));
    const result = runAudit(fullDeck(atraxa(), gcSeven), RULESET_2026, { bracket: 4 });
    expect(result.gameChangers.count).toBe(7);
    expect(result.numericBracketFit.outcome).toBe('fail');
    const reasons = result.numericBracketFit.reasons.join(' ');
    expect(reasons).toContain('exceeds cap 6');
    expect(reasons).toContain('Demonic Tutor');
    expect(result.ok).toBe(false);
  });

  it('R02: four permanent fast mana fail the B4 fast-mana cap even within the GC cap', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const fastMana = ['Ancient Tomb', 'Chrome Mox', 'Mana Vault', 'Grim Monolith'].map((name) =>
      namedCard(ruleset, name, { typeLine: 'Land' }),
    );
    const others = [namedCard(ruleset, 'Rhystic Study'), namedCard(ruleset, 'Cyclonic Rift')];
    const result = runAudit(fullDeck(atraxa(), [...fastMana, ...others]), RULESET_2026, {
      bracket: 4,
    });
    expect(result.gameChangers.count).toBe(6);
    expect(result.gameChangers.permanentFastManaCount).toBe(4);
    expect(result.numericBracketFit.outcome).toBe('fail');
    expect(result.numericBracketFit.reasons.join(' ')).toContain('fast mana count 4 exceeds cap 3');
    expect(result.ok).toBe(false);
  });

  it('R03: Sol Ring is explicitly not a Game Changer in the reviewed ruleset', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const solRing = card({ name: 'Sol Ring', typeLine: 'Artifact' });
    const gcSix = [
      'Demonic Tutor',
      'Vampiric Tutor',
      'Mystical Tutor',
      'Enlightened Tutor',
      'Worldly Tutor',
      'Gamble',
    ].map((name) => namedCard(ruleset, name));
    const result = runAudit(fullDeck(atraxa(), [solRing, ...gcSix]), RULESET_2026, { bracket: 4 });
    expect(result.gameChangers.count).toBe(6); // Sol Ring not counted
    expect(result.gameChangers.permanentFastManaCount).toBe(0);
    expect(result.numericBracketFit.outcome).toBe('pass');
    expect(ruleset.gameChangers.some((entry) => entry.name === 'Sol Ring')).toBe(false);
    expect(ruleset.notes).toContain('Sol Ring is not a Game Changer');
  });

  it('R04: Griselbrand is a legal Game Changer after the update and banned before it', () => {
    const rulesetDec = loadRuleset(RULESET_2026);
    const rulesetFeb = loadRuleset(RULESET_FEB);
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['B'] });
    const filler = Array.from({ length: 98 }, () => card({ name: 'Filler' }));
    const griselbrand = namedCard(rulesetDec, 'Griselbrand', {
      typeLine: 'Legendary Creature — Demon',
    });

    const after = runAudit([commanderCard, griselbrand, ...filler], RULESET_2026, { bracket: 4 });
    expect(after.banViolations).toHaveLength(0);
    const entry = after.gameChangers.entries.find((e) => e.name === 'Griselbrand');
    expect(entry?.category).toBe('resource_advantage');
    expect(entry?.rulesetId).toBe(RULESET_2026);

    const before = runAudit([commanderCard, griselbrand, ...filler], RULESET_FEB, { bracket: 4 });
    expect(before.banViolations).toHaveLength(1);
    expect(firstOf(before.banViolations).code).toBe('banned_card');
    expect(firstOf(before.banViolations).message).toContain('commander-2026-02-09');
    expect(before.gameChangers.entries.some((e) => e.name === 'Griselbrand')).toBe(false);

    // Sylvan Primordial follows the same dated pattern.
    const sylvan = namedCard(rulesetDec, 'Sylvan Primordial', { typeLine: 'Creature — Avatar' });
    const greenCommander = commander({ name: 'Test Commander', colorIdentity: ['G'] });
    const afterSylvan = runAudit([greenCommander, sylvan, ...filler], RULESET_2026, { bracket: 4 });
    expect(afterSylvan.banViolations).toHaveLength(0);
    expect(afterSylvan.gameChangers.entries.some((e) => e.name === 'Sylvan Primordial')).toBe(true);
    const beforeSylvan = runAudit([greenCommander, sylvan, ...filler], RULESET_FEB, { bracket: 4 });
    expect(beforeSylvan.banViolations).toHaveLength(1);
    expect(rulesetFeb.banned.some((entry) => entry.name === 'Sylvan Primordial')).toBe(true);
  });

  it('R05: a user bracket label is preserved next to the numeric failure', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const gcSeven = [
      'Demonic Tutor',
      'Vampiric Tutor',
      'Mystical Tutor',
      'Enlightened Tutor',
      'Worldly Tutor',
      'Gamble',
      'Intuition',
    ].map((name) => namedCard(ruleset, name));
    const result = runAudit(fullDeck(atraxa(), gcSeven), RULESET_2026, { declaredBracket: 3 });
    expect(result.declaredBracket).toBe(3);
    expect(result.numericBracketFit.bracket).toBe(3);
    expect(result.numericBracketFit.outcome).toBe('fail');
    expect(result.numericBracketFit.reasons.join(' ')).toContain('exceeds cap 3');
  });

  it('R06: six legal Game Changers pass numerically but a reviewed combo requires review', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const gcSix = [
      'Rhystic Study',
      'Cyclonic Rift',
      'Smothering Tithe',
      'Necropotence',
      'Force of Will',
      'Seedborn Muse',
    ].map((name) => namedCard(ruleset, name));
    const combo = [
      namedCard(ruleset, 'Kiki-Jiki, Mirror Breaker', { colorIdentity: ['R'] }),
      namedCard(ruleset, 'Deceiver Exarch'),
    ];
    const result = runAudit(fullDeck(atraxa(), [...gcSix, ...combo]), RULESET_2026, { bracket: 4 });
    expect(result.gameChangers.count).toBe(6);
    expect(result.numericBracketFit.outcome).toBe('pass');
    expect(result.playPatternReview).toBe('required');
    expect(result.playPatternFlags.some((flag) => flag.pattern === 'two_card_combo')).toBe(true);
    // Review required does not flip the numeric verdict into a failure.
    expect(result.ok).toBe(true);
  });

  it('R06: a second extra-turn card triggers the official heuristic review flag', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const commanderCard = commander({ name: 'Test Commander' });
    // Two copies of one extra-turn card already trip the official
    // "no more than one extra-turn card" heuristic.
    const doubled = namedCard(ruleset, 'Time Warp', { typeLine: 'Sorcery', quantity: 2 });
    const result = runAudit(fullDeck(commanderCard, [doubled]), RULESET_2026, { bracket: 4 });
    expect(result.numericBracketFit.outcome).toBe('pass');
    expect(result.playPatternReview).toBe('required');
    expect(result.playPatternFlags.some((flag) => flag.pattern === 'extra_turns')).toBe(true);
    // A single extra-turn card stays under the heuristic.
    const single = runAudit(
      fullDeck(commanderCard, [namedCard(ruleset, 'Time Warp', { typeLine: 'Sorcery' })]),
      RULESET_2026,
      { bracket: 4 },
    );
    expect(single.playPatternReview).toBe('not_required');
  });

  it('mass land denial is barred up to Bracket 4 and produces a numeric failure', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['W'] });
    const armageddon = namedCard(ruleset, 'Armageddon', { typeLine: 'Sorcery' });
    const b3 = runAudit(fullDeck(commanderCard, [armageddon]), RULESET_2026, { bracket: 3 });
    expect(b3.numericBracketFit.outcome).toBe('fail');
    expect(b3.numericBracketFit.reasons.join(' ')).toContain('mass land denial barred');
    const b4 = runAudit(fullDeck(commanderCard, [armageddon]), RULESET_2026, { bracket: 4 });
    expect(b4.numericBracketFit.outcome).toBe('fail');
    const b5 = runAudit(fullDeck(commanderCard, [armageddon]), RULESET_2026, { bracket: 5 });
    expect(b5.numericBracketFit.outcome).toBe('pass');
  });

  it('an unknown deck format never yields a legality pass', () => {
    const commanderCard = commander({ name: 'Test Commander' });
    const filler = Array.from({ length: 99 }, () => card({ name: 'Filler' }));
    const unknown = runAudit([commanderCard, ...filler], RULESET_2026, { format: null });
    expect(unknown.formatLegality).toBe('unknown');
    expect(unknown.auditComplete).toBe(false);
    expect(unknown.ok).toBe(false);
    expect(unknown.confidence).toBe('unknown');
    const legacy = runAudit([commanderCard, ...filler], RULESET_2026, { format: 'legacy' });
    expect(legacy.formatLegality).toBe('fail');
    expect(legacy.ok).toBe(false);
  });

  it('banned cards are reported per the selected ruleset; companion-only bans stay in their lane', () => {
    const ruleset = loadRuleset(RULESET_2026);
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['B'] });
    // Mana Crypt is on the December 2026 ban list.
    expect(ruleset.banned.some((entry) => entry.name === 'Mana Crypt')).toBe(true);
    const manaCrypt = namedCard(ruleset, 'Mana Crypt', { typeLine: 'Artifact' });
    const result = runAudit(fullDeck(commanderCard, [manaCrypt]), RULESET_2026, { bracket: 3 });
    expect(result.banViolations).toHaveLength(1);
    const banViolation = result.banViolations[0];
    expect(banViolation?.code).toBe('banned_card');

    // Lutri in the main 99 is legal; as the companion it is banned.
    const lutri = namedCard(ruleset, 'Lutri, the Spellchaser', {
      colorIdentity: ['U', 'R'],
      typeLine: 'Legendary Creature — Otter',
    });
    const inMain = runAudit(
      [
        commander({ name: 'Test Commander', colorIdentity: ['U', 'R'] }),
        lutri,
        ...Array.from({ length: 98 }, () => card({ name: 'Filler' })),
      ],
      RULESET_2026,
      { bracket: 4 },
    );
    expect(inMain.banViolations).toHaveLength(0);
    const lutriCompanion = namedCard(ruleset, 'Lutri, the Spellchaser', {
      board: 'companions',
      colorIdentity: ['U', 'R'],
      typeLine: 'Legendary Creature — Otter',
    });
    const asCompanion = runAudit(
      [
        commander({ name: 'Test Commander', colorIdentity: ['U', 'R'] }),
        lutriCompanion,
        ...Array.from({ length: 99 }, () => card({ name: 'Filler' })),
      ],
      RULESET_2026,
      { bracket: 4 },
    );
    expect(asCompanion.banViolations.some((v) => v.code === 'banned_as_companion')).toBe(true);
    expect(asCompanion.ok).toBe(false);
  });

  it('category bans (conspiracy, ante) are detected from card data', () => {
    const commanderCard = commander({ name: 'Test Commander', colorIdentity: ['B'] });
    // Conspiracies are their own card type (e.g. Advantageous Proclamation).
    const conspiracy = card({
      name: 'Advantageous Proclamation',
      colorIdentity: [],
      typeLine: 'Conspiracy',
    });
    const anteCard = card({
      name: 'Ante Machine',
      colorIdentity: [],
      typeLine: 'Artifact',
      oracleText: 'Remove the top card of your library from the game face down: ante Ante Machine.',
    });
    const result = runAudit(fullDeck(commanderCard, [conspiracy, anteCard]), RULESET_2026, {
      bracket: 5,
    });
    expect(result.banViolations.filter((v) => v.code === 'banned_category')).toHaveLength(2);
  });

  it('an unverified companion blocks a clean pass (restriction not mechanically verified)', () => {
    const thrasios = commander({
      name: 'Thrasios, Triton Hero',
      colorIdentity: ['U', 'G'],
      oracleText: 'Partner',
    });
    const lurrus = card({
      name: 'Lurrus of the Dream-Den',
      board: 'companions',
      colorIdentity: ['W', 'B'],
      typeLine: 'Legendary Cat Nightmare',
      oracleText: 'Companion — Each permanent card in your starting deck has mana value 2 or less.',
    });
    const filler = Array.from({ length: 98 }, () => BASIC_ISLAND);
    const result = runAudit([thrasios, lurrus, ...filler], RULESET_2026, { bracket: 3 });
    expect(result.companionIssue?.code).toBe('companion_restriction_unverified');
    expect(result.auditComplete).toBe(false);
    expect(result.confidence).toBe('partial');
    expect(result.ok).toBe(false);
  });
});
