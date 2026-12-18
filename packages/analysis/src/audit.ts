import {
  AUDIT_ENGINE_VERSION,
  type AuditCardRef,
  type AuditColorViolation,
  type AuditCommander,
  type AuditConfidence,
  type AuditGameChangerEntry,
  type AuditIssue,
  type AuditNumericBracketFit,
  type AuditOutcome,
  type AuditPlayPatternFlag,
  type AuditReport,
  type ColorLetter,
  type RulesetFile,
} from '@moxfield-companion/contracts';
import { MAIN_COUNT_BOARDS, compareStrings, nameKey, type Board } from '@moxfield-companion/domain';

/**
 * Commander legality and bracket audit engine (PLAN.md §10.2). Pure
 * functions: input is an already-resolved deck plus a validated ruleset; no
 * I/O, catalog access, or database code lives here.
 */

export interface AuditedFace {
  name: string;
  oracleId: string | null;
  colorIdentity: ColorLetter[] | null;
  typeLine: string | null;
}

/** One deck slot with its catalog-resolved data attached. */
export interface AuditedCard {
  board: Board;
  quantity: number;
  rawName: string;
  name: string | null;
  oracleId: string | null;
  colorIdentity: ColorLetter[] | null;
  typeLine: string | null;
  layout: string | null;
  oracleText: string | null;
  faces: AuditedFace[];
}

export interface AuditDeckInput {
  deckId: string;
  deckName: string;
  format: string | null;
  revisionId: string | null;
  revisionObservedAt: string | null;
  declaredBracket: number | null;
  sourceBracketEstimate: number | null;
  cards: AuditedCard[];
}

export interface AuditRunOptions {
  /** Explicit numeric bracket from the invocation (--bracket), if any. */
  bracket?: number | null;
  catalogVersion: string | null;
  rulesetId: string;
  rulesetEffectiveDate: string;
  rulesetStatus: string;
  rulesetDigest: string;
}

export type AuditEngineResult = Omit<AuditReport, 'schemaVersion' | 'command'>;

const EXPECTED_DECK_SIZE = 100;

function cardRef(card: AuditedCard): AuditCardRef {
  return {
    name: card.name,
    rawName: card.rawName,
    oracleId: card.oracleId,
    board: card.board,
    quantity: card.quantity,
  };
}

function isBasicLand(card: AuditedCard): boolean {
  // Covers "Basic Land — Forest" and "Basic Snow Land — Forest".
  return (card.typeLine?.startsWith('Basic') && card.typeLine.includes('Land')) ?? false;
}

function colorIdentityOf(card: AuditedCard): ColorLetter[] | null {
  if (card.colorIdentity !== null) return card.colorIdentity;
  const union: ColorLetter[] = [];
  for (const face of card.faces) {
    for (const color of face.colorIdentity ?? []) {
      if (!union.includes(color)) union.push(color);
    }
  }
  return union.length > 0 || card.faces.length > 0 ? union : null;
}

function withinSubset(cardColors: ColorLetter[], identity: ColorLetter[]): boolean {
  return cardColors.every((color) => identity.includes(color));
}

function issue(code: string, message: string, cards: AuditedCard[] = []): AuditIssue {
  return { code, message, cards: cards.map(cardRef) };
}

function singletonKey(card: AuditedCard): string {
  return card.oracleId ?? `name:${nameKey(card.rawName)}`;
}

interface SingletonGroup {
  key: string;
  cards: AuditedCard[];
  quantity: number;
}

function groupSingletons(cards: AuditedCard[]): SingletonGroup[] {
  const groups = new Map<string, SingletonGroup>();
  for (const card of cards) {
    const key = singletonKey(card);
    const existing = groups.get(key);
    if (existing) {
      existing.cards.push(card);
      existing.quantity += card.quantity;
    } else {
      groups.set(key, { key, cards: [card], quantity: card.quantity });
    }
  }
  return [...groups.values()];
}

function checkCommanderEligibility(card: AuditedCard): AuditIssue | null {
  if (card.oracleId === null) {
    return issue(
      'commander_unresolved',
      `commander "${card.rawName}" is unresolved; eligibility cannot be verified`,
      [card],
    );
  }
  if (card.typeLine === null) {
    return issue(
      'commander_eligibility_unknown',
      `commander "${card.rawName}" has no type line in the catalog`,
      [card],
    );
  }
  const typeLine = card.typeLine;
  const text = card.oracleText ?? '';
  const legendary = typeLine.includes('Legendary');
  const creature = typeLine.includes('Creature');
  const planeswalker = typeLine.includes('Planeswalker');
  // WOTC's 2025 rules update allows Legendary Vehicles and Spacecraft to
  // start the game in the command zone (e.g. Hearthhull, the Worldseed).
  const vehicle = typeLine.includes('Vehicle');
  const spacecraft = typeLine.includes('Spacecraft');
  const backgroundEnchantment = typeLine.includes('Enchantment') && /Background/.test(text);
  if (legendary && (creature || vehicle || spacecraft)) return null;
  if (legendary && planeswalker && /can be your commander/.test(text)) return null;
  if (backgroundEnchantment && /can be your commander/.test(text)) return null;
  if (planeswalker && !legendary && /can be your commander/.test(text)) return null;
  return issue(
    'invalid_commander',
    `"${card.rawName}" is not a legal commander (type line: ${typeLine})`,
    [card],
  );
}

interface PartnerProfile {
  /** "Partner with <name>" — must pair with that exact card. */
  partnerWith: string | null;
  /** Plain "Partner" keyword. */
  partner: boolean;
  /** "Friends forever" pairs. */
  friendsForever: boolean;
  /** "Choose a Background" commander. */
  chooseBackground: boolean;
  /** The card is itself a Background enchantment. */
  isBackground: boolean;
  /** Other pairing mechanics the engine does not implement. */
  otherMechanism: boolean;
}

function partnerProfile(card: AuditedCard): PartnerProfile {
  const text = card.oracleText ?? '';
  const withMatch = /Partner with ([^.,;"·]+)(?=[.,;"·]|\n|$)/.exec(text);
  const partnerWithName = withMatch?.[1]?.trim() ?? null;
  return {
    partnerWith: partnerWithName,
    partner: /\bPartner\b/.test(text) && partnerWithName === null,
    friendsForever: /Friends forever/.test(text),
    chooseBackground: /Choose a Background/.test(text),
    isBackground: card.typeLine?.includes('Background') ?? false,
    otherMechanism: /Doctor's companion|Emblem|Time Lord/.test(text),
  };
}

function checkPartnerPairing(a: AuditedCard, b: AuditedCard): AuditIssue | null {
  if (a.oracleId === null || b.oracleId === null) {
    return issue(
      'partner_unknown',
      'partner compatibility cannot be verified with unresolved commanders',
      [a, b],
    );
  }
  const pa = partnerProfile(a);
  const pb = partnerProfile(b);
  const na = a.name ?? a.rawName;
  const nb = b.name ?? b.rawName;

  if (pa.otherMechanism || pb.otherMechanism) {
    return issue(
      'partner_mechanism_unknown',
      'commander pairing uses a mechanic this engine does not implement yet',
      [a, b],
    );
  }
  if (pa.partnerWith && pb.partnerWith) {
    return issue(
      'invalid_partner',
      `"${na}" and "${nb}" both use "Partner with", which pairs a commander with a non-partner card, not another partner-with commander`,
      [a, b],
    );
  }
  if (pa.partnerWith && nameKey(pa.partnerWith) !== nameKey(nb)) {
    return issue('invalid_partner', `"${na}" must partner with "${pa.partnerWith}", not "${nb}"`, [
      a,
      b,
    ]);
  }
  if (pb.partnerWith && nameKey(pb.partnerWith) !== nameKey(na)) {
    return issue('invalid_partner', `"${nb}" must partner with "${pb.partnerWith}", not "${na}"`, [
      a,
      b,
    ]);
  }
  if (pa.partnerWith || pb.partnerWith) return null; // exact match already verified
  if (pa.friendsForever && pb.friendsForever) return null;
  if (pa.chooseBackground && pb.isBackground) return null;
  if (pb.chooseBackground && pa.isBackground) return null;
  if (pa.isBackground && pb.isBackground) {
    return issue('invalid_partner', 'two Background cards cannot command together', [a, b]);
  }
  if (pa.partner && pb.partner) return null;
  if (pa.isBackground || pb.isBackground || pa.chooseBackground || pb.chooseBackground) {
    return issue(
      'invalid_partner',
      'Background pairing requires one "Choose a Background" commander',
      [a, b],
    );
  }
  if (pa.friendsForever || pb.friendsForever) {
    return issue('invalid_partner', '"Friends forever" commanders pair only with each other', [
      a,
      b,
    ]);
  }
  return issue('invalid_partner', `"${na}" and "${nb}" have no compatible partner mechanics`, [
    a,
    b,
  ]);
}

function identityUnion(colors: (ColorLetter[] | null)[]): ColorLetter[] | null {
  const usable = colors.filter(
    (colorsOrNull): colorsOrNull is ColorLetter[] => colorsOrNull !== null,
  );
  if (usable.length === 0) return null;
  const union: ColorLetter[] = [];
  for (const set of usable) {
    for (const color of set) {
      if (!union.includes(color)) union.push(color);
    }
  }
  return union.sort(compareStrings);
}

function bracketRuleFor(ruleset: RulesetFile, bracket: number) {
  return ruleset.brackets[String(bracket) as '1' | '2' | '3' | '4' | '5'] ?? null;
}

export function auditDeck(
  deck: AuditDeckInput,
  ruleset: RulesetFile,
  options: AuditRunOptions,
): AuditEngineResult {
  const warnings: string[] = [];
  const commanderSlots = deck.cards.filter((card) => card.board === 'commanders');
  const companionSlots = deck.cards.filter((card) => card.board === 'companions');
  const counted = deck.cards.filter((card) => MAIN_COUNT_BOARDS.includes(card.board));
  const unresolved = deck.cards.filter((card) => card.oracleId === null);

  // Stage 1: format and content completeness.
  let formatLegality: AuditOutcome;
  if (deck.format === null || deck.format === undefined) {
    formatLegality = 'unknown';
    warnings.push('deck format is unknown; treat every legality result as unverified');
  } else if (deck.format === 'commander') {
    formatLegality = 'pass';
  } else {
    formatLegality = 'fail';
  }
  const unresolvedNames = unresolved.map((card) => card.rawName).sort(compareStrings);
  if (unresolved.length > 0) {
    const firstUnresolved = unresolvedNames[0];
    warnings.push(
      `${unresolved.length} card(s) unresolved against the catalog${firstUnresolved ? ` (first: ${firstUnresolved})` : ''}; audit is incomplete and cannot pass (D10)`,
    );
  }
  // D07: MDFCs occupy one slot as their front face; their optional land
  // faces are reported separately so land-count heuristics stay honest.
  const mdfcLandOptions = counted.filter(
    (card) =>
      card.faces.length > 0 &&
      card.faces.some((face) => face.typeLine?.includes('Land') ?? false) &&
      card.faces.some((face) => !(face.typeLine?.includes('Land') ?? false)),
  );
  if (mdfcLandOptions.length > 0) {
    warnings.push(
      `${mdfcLandOptions.length} modal double-faced card(s) provide optional land faces; they are counted as their front faces (${mdfcLandOptions
        .map((card) => card.name ?? card.rawName)
        .sort(compareStrings)
        .join(', ')})`,
    );
  }

  // Stage 2: commander eligibility and partner compatibility.
  const commanders: AuditCommander[] = [];
  const commanderIssues: AuditIssue[] = [];
  for (const slot of commanderSlots) {
    const eligibility = checkCommanderEligibility(slot);
    commanders.push({
      name: slot.name ?? slot.rawName,
      oracleId: slot.oracleId,
      colorIdentity: colorIdentityOf(slot),
      issues: eligibility ? [eligibility] : [],
    });
    if (eligibility) commanderIssues.push(eligibility);
  }
  if (commanderSlots.length > 2) {
    const tooMany = issue(
      'commander_count',
      `commander deck has ${commanderSlots.length} commander slots; at most two are allowed`,
      commanderSlots,
    );
    commanderIssues.push(tooMany);
  }
  if (commanderSlots.length === 2) {
    const firstCommander = commanderSlots[0];
    const secondCommander = commanderSlots[1];
    if (firstCommander && secondCommander) {
      const pairing = checkPartnerPairing(firstCommander, secondCommander);
      if (pairing) {
        commanderIssues.push(pairing);
        for (const commander of commanders) commander.issues.push(pairing);
      }
    }
  }
  // Unknown eligibility blocks a clean pass (§10.2: mark unimplemented cases unknown).
  const commanderUnknown = commanders.some((commander) =>
    commander.issues.some((i) => i.code.endsWith('_unknown')),
  );

  // Stage 3: deck size, singleton by functional identity, quantity exceptions.
  const mainCount = counted.reduce((sum, card) => sum + card.quantity, 0);
  const deckSizeOutcome: AuditOutcome =
    mainCount === EXPECTED_DECK_SIZE && commanderSlots.length >= 1 ? 'pass' : 'fail';
  const exceptionByOracle = new Map(
    ruleset.quantityExceptions.map((exception) => [exception.oracleId, exception]),
  );
  const singletonViolations: AuditIssue[] = [];
  for (const group of groupSingletons(counted)) {
    if (group.quantity <= 1) continue;
    const representative = group.cards[0];
    if (!representative) continue;
    const isBasic = group.cards.every(isBasicLand);
    if (isBasic) continue;
    const exception = representative.oracleId
      ? exceptionByOracle.get(representative.oracleId)
      : undefined;
    if (exception && (exception.maxCopies === null || group.quantity <= exception.maxCopies)) {
      continue;
    }
    const allowed = exception?.maxCopies ?? 1;
    const message =
      exception && exception.maxCopies !== null
        ? `"${representative.name ?? representative.rawName}" appears ${group.quantity} times; the reviewed ruleset allows at most ${allowed}`
        : `"${representative.name ?? representative.rawName}" appears ${group.quantity} times; singleton format allows 1`;
    singletonViolations.push(
      issue(
        representative.oracleId === null ? 'singleton_unresolved' : 'singleton_quantity',
        message,
        group.cards,
      ),
    );
  }

  // Stage 4: color identity, including faces.
  const identity = identityUnion(commanders.map((commander) => commander.colorIdentity));
  const colorViolations: AuditColorViolation[] = [];
  if (identity === null) {
    warnings.push('color identity is unknown; card color checks are not evaluated');
  } else {
    for (const card of deck.cards) {
      if (card.board === 'other') continue;
      const cardColors = colorIdentityOf(card);
      if (cardColors === null) {
        warnings.push(
          `color identity of "${card.name ?? card.rawName}" is unknown; audit is partial`,
        );
        continue;
      }
      if (!withinSubset(cardColors, identity)) {
        colorViolations.push({
          card: cardRef(card),
          cardColors: [...cardColors].sort(compareStrings),
          identityColors: identity,
        });
      }
    }
  }

  // Stage 5: bans under the selected ruleset, companion restriction.
  const bannedEverywhere = new Map(ruleset.banned.map((banned) => [banned.oracleId, banned]));
  const bannedCompanion = new Map(
    ruleset.companionOnlyBans.map((banned) => [banned.oracleId, banned]),
  );
  const banViolations: AuditIssue[] = [];
  for (const card of deck.cards) {
    if (card.oracleId === null) continue;
    const banned = bannedEverywhere.get(card.oracleId);
    if (banned) {
      banViolations.push(
        issue(
          'banned_card',
          `"${card.name ?? card.rawName}" is banned in Commander per ${ruleset.id}`,
          [card],
        ),
      );
      continue;
    }
    const companionBan = bannedCompanion.get(card.oracleId);
    if (companionBan && card.board === 'companions') {
      banViolations.push(
        issue(
          'banned_as_companion',
          `"${card.name ?? card.rawName}" is banned as a companion per ${ruleset.id}`,
          [card],
        ),
      );
    }
  }
  let companionIssue: AuditIssue | null = null;
  const lutriLike = companionSlots.filter(
    (card) => card.oracleId !== null && bannedCompanion.has(card.oracleId),
  );
  const firstCompanion = companionSlots[0];
  if (firstCompanion && firstCompanion.oracleId === null) {
    companionIssue = issue(
      'companion_unresolved',
      `companion "${firstCompanion.rawName}" is unresolved; its restriction cannot be verified`,
      companionSlots,
    );
  } else if (firstCompanion && lutriLike.length === 0) {
    // Companion deck-building restrictions are not mechanically verifiable
    // from rules text yet; flag for review instead of claiming compliance.
    companionIssue = issue(
      'companion_restriction_unverified',
      `companion "${firstCompanion.name ?? firstCompanion.rawName}" restriction requires manual review`,
      companionSlots,
    );
    warnings.push('companion restrictions are not mechanically verified; review required');
  }
  const conspiracyLike = deck.cards.filter((card) => card.typeLine?.includes('Conspiracy'));
  for (const card of conspiracyLike) {
    banViolations.push(
      issue(
        'banned_category',
        `"${card.name ?? card.rawName}" is a Conspiracy (banned category) per ${ruleset.id}`,
        [card],
      ),
    );
  }
  const anteCards = deck.cards.filter(
    (card) => card.oracleText !== null && /\bante\b/i.test(card.oracleText),
  );
  for (const card of anteCards) {
    banViolations.push(
      issue(
        'banned_category',
        `"${card.name ?? card.rawName}" references ante (banned category) per ${ruleset.id}`,
        [card],
      ),
    );
  }
  warnings.push(
    'offensive-content category bans are not detectable mechanically; assume none unless reviewed',
  );

  // Stage 1 verdict finalization: the audit is complete only when the format
  // is known, every card resolved, and both commander and companion checks
  // could actually reach a verdict (unimplemented mechanics stay unknown).
  const auditComplete =
    formatLegality !== 'unknown' &&
    unresolved.length === 0 &&
    commanderSlots.length >= 1 &&
    commanderSlots.length <= 2 &&
    !commanderUnknown &&
    companionIssue === null;
  const confidence: AuditConfidence = auditComplete
    ? 'complete'
    : formatLegality === 'unknown'
      ? 'unknown'
      : 'partial';

  // Stage 6: Game Changer counts (distinct identities, duplicates reported
  // separately by the singleton check).
  const gcByOracle = new Map(ruleset.gameChangers.map((entry) => [entry.oracleId, entry]));
  const gcEntries: AuditGameChangerEntry[] = [];
  const seenGc = new Set<string>();
  for (const card of counted) {
    if (card.oracleId === null) continue;
    const entry = gcByOracle.get(card.oracleId);
    if (!entry || seenGc.has(card.oracleId)) continue;
    seenGc.add(card.oracleId);
    gcEntries.push({
      name: card.name ?? entry.name,
      oracleId: card.oracleId,
      category: entry.category,
      board: card.board,
      quantity: card.quantity,
      rulesetId: ruleset.id,
    });
  }
  const gcCount = gcEntries.length;
  const fastManaCount = gcEntries.filter(
    (entry) => entry.category === 'permanent_fast_mana',
  ).length;

  // Stage 7: bracket-relevant play patterns from reviewed data.
  const playPatternFlags: AuditPlayPatternFlag[] = [];
  const deckOracleIds = new Set(
    deck.cards.filter((c) => c.oracleId !== null).map((c) => c.oracleId as string),
  );
  const refForOracle = (oracleId: string): AuditedCard[] =>
    deck.cards.filter((card) => card.oracleId === oracleId);
  for (const combo of ruleset.playPatterns.twoCardCombos) {
    const [a, b] = combo.cards;
    if (deckOracleIds.has(a.oracleId) && deckOracleIds.has(b.oracleId)) {
      playPatternFlags.push({
        pattern: 'two_card_combo',
        cards: [...refForOracle(a.oracleId), ...refForOracle(b.oracleId)].map(cardRef),
        detail: `${a.name} + ${b.name} (reviewed two-card combo)`,
      });
    }
  }
  const extraTurnOracleIds = new Set(
    ruleset.playPatterns.extraTurns.map((entry) => entry.oracleId),
  );
  const extraTurnSlots = counted.filter(
    (card) => card.oracleId !== null && extraTurnOracleIds.has(card.oracleId),
  );
  const extraTurnCopies = extraTurnSlots.reduce((sum, card) => sum + card.quantity, 0);
  if (extraTurnSlots.length > 1 || extraTurnCopies > 1) {
    playPatternFlags.push({
      pattern: 'extra_turns',
      cards: extraTurnSlots.map(cardRef),
      detail: `${extraTurnSlots.length} extra-turn card kind(s), ${extraTurnCopies} copies; the official heuristic flags intent to take more than one additional turn`,
    });
  }
  const mldInDeck = ruleset.playPatterns.massLandDenial.filter((entry) =>
    deckOracleIds.has(entry.oracleId),
  );
  if (mldInDeck.length > 0) {
    playPatternFlags.push({
      pattern: 'mass_land_denial',
      cards: mldInDeck.flatMap((entry) => refForOracle(entry.oracleId)).map(cardRef),
      detail: `mass land denial present: ${mldInDeck.map((entry) => entry.name).join(', ')}`,
    });
  }

  // Stage 8: numeric bracket fit (counts only; play patterns never flip a
  // numeric pass — R06) and the separate review verdict.
  const bracket = options.bracket ?? deck.declaredBracket ?? deck.sourceBracketEstimate;
  let numericBracketFit: AuditNumericBracketFit;
  if (bracket === null || bracket === undefined) {
    numericBracketFit = {
      bracket: null,
      outcome: 'unknown',
      reasons: [
        'no bracket was specified; pass a numeric bracket, the deck label, or a source estimate',
      ],
    };
  } else {
    const rule = bracketRuleFor(ruleset, bracket);
    if (!rule) {
      numericBracketFit = {
        bracket,
        outcome: 'unknown',
        reasons: [`ruleset ${ruleset.id} does not define bracket ${bracket}`],
      };
    } else {
      const reasons: string[] = [];
      if (rule.maxGameChangers !== null && gcCount > rule.maxGameChangers) {
        const offenders = gcEntries
          .slice()
          .sort((a, b) => compareStrings(a.name, b.name))
          .map((entry) => entry.name);
        reasons.push(
          `game changer count ${gcCount} exceeds cap ${rule.maxGameChangers} (${offenders.join(', ')})`,
        );
      }
      if (
        rule.maxPermanentFastManaGameChangers !== null &&
        fastManaCount > rule.maxPermanentFastManaGameChangers
      ) {
        const offenders = gcEntries
          .filter((entry) => entry.category === 'permanent_fast_mana')
          .map((entry) => entry.name)
          .sort(compareStrings);
        reasons.push(
          `permanent fast mana count ${fastManaCount} exceeds cap ${rule.maxPermanentFastManaGameChangers} (${offenders.join(', ')})`,
        );
      }
      if (rule.massLandDenial === 'barred' && mldInDeck.length > 0) {
        reasons.push(
          `mass land denial barred in bracket ${bracket}: ${mldInDeck.map((entry) => entry.name).join(', ')}`,
        );
      }
      if (unresolved.length > 0) {
        reasons.push(
          `audit incomplete (${unresolved.length} unresolved cards); numeric fit cannot be verified`,
        );
      }
      numericBracketFit = {
        bracket,
        outcome: unresolved.length > 0 ? 'unknown' : reasons.length > 0 ? 'fail' : 'pass',
        reasons,
      };
    }
  }
  const playPatternReview: AuditReport['playPatternReview'] = !auditComplete
    ? 'unknown'
    : playPatternFlags.length > 0
      ? 'required'
      : 'not_required';

  // Two-card combos and bracket-barred patterns DO count as numeric-fit
  // failures where the official rule is unconditional ("barred"); the
  // intent-based variants stay review flags only.
  if (bracket !== null && bracket !== undefined) {
    const rule = bracketRuleFor(ruleset, bracket);
    if (rule && rule.twoCardCombos === 'barred') {
      const comboFlags = playPatternFlags.filter((flag) => flag.pattern === 'two_card_combo');
      for (const flag of comboFlags) {
        numericBracketFit.reasons.push(
          `two-card combo barred in bracket ${bracket}: ${flag.detail}`,
        );
        if (numericBracketFit.outcome === 'pass') numericBracketFit.outcome = 'fail';
      }
    }
  }

  const hardFailures =
    formatLegality === 'fail' ||
    deckSizeOutcome === 'fail' ||
    singletonViolations.length > 0 ||
    colorViolations.length > 0 ||
    banViolations.length > 0 ||
    commanderIssues.some((i) => !i.code.endsWith('_unknown')) ||
    commanderUnknown ||
    companionIssue?.code === 'banned_as_companion' ||
    numericBracketFit.outcome === 'fail';
  const ok = auditComplete && !hardFailures && formatLegality === 'pass';

  return {
    ok,
    deckId: deck.deckId,
    deckName: deck.deckName,
    revisionId: deck.revisionId,
    revisionObservedAt: deck.revisionObservedAt,
    rulesetId: options.rulesetId,
    rulesetEffectiveDate: options.rulesetEffectiveDate,
    rulesetStatus: options.rulesetStatus,
    rulesetDigest: options.rulesetDigest,
    catalogVersion: options.catalogVersion,
    auditEngineVersion: AUDIT_ENGINE_VERSION,
    confidence,
    auditComplete,
    formatLegality,
    commanders,
    deckSize: {
      count: mainCount,
      expected: EXPECTED_DECK_SIZE,
      outcome: commanderSlots.length === 0 ? 'unknown' : deckSizeOutcome,
    },
    singletonViolations,
    colorIdentity: {
      colors: identity,
      violations: colorViolations,
    },
    banViolations,
    companionIssue,
    gameChangers: {
      count: gcCount,
      permanentFastManaCount: fastManaCount,
      entries: gcEntries,
    },
    numericBracketFit,
    playPatternReview,
    playPatternFlags,
    declaredBracket: deck.declaredBracket,
    sourceBracketEstimate: deck.sourceBracketEstimate,
    unresolvedCards: unresolved.map((card) => ({
      rawName: card.rawName,
      quantity: card.quantity,
      board: card.board,
    })),
    warnings,
  };
}
