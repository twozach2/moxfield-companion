import {
  ALLOWLISTED_BINDING_FAMILY_IDS,
  bindingFamilyDefinitionSchema,
  type BindingDecision,
  type BindingDecisionReason,
  type BindingFamilyDefinition,
  type BindingProposal,
  type BindingProposalRole,
  type BindingRole,
  type ReadinessCandidateRecord,
  type ReadinessEvidenceInput,
} from '@moxfield-companion/contracts';
import { compareStrings, nameKey } from '@moxfield-companion/domain';

/**
 * Pure binding-proposal reducer (VAL-QUAL-014/015). Deterministic: no
 * filesystem, database, network or process access, and no prose-to-code —
 * the only representation is the typed allowlisted family whose shape
 * mirrors the existing strict TSV `ManaLoopRecipe` rows handled by the
 * existing Java `CounterDamagePayoff`.
 *
 * A binding attempt classifies each variant piece against the family's
 * reviewed role registry (canonical card names; the deck's resolved Oracle
 * ids are what gets bound). Anything unsafe or unresolved is rejected or
 * sent to explicit review — never proposed as ready execution. The generated
 * proposal is always `status: 'proposed'`, `executable: false`,
 * `reviewed: false`; classification labels ride along for inspection only
 * and never prove a mechanism, payoff or capability.
 */

/** Board value of a deck revision slot (decks may carry extra boards). */
export type DeckBoard = string;

export interface BindingDeckSurfaceInput {
  deckId: string;
  revisionId: string;
  functionalHash: string;
  /** Every resolved/unresolved revision slot with its board and quantity. */
  cards: ReadonlyArray<{
    oracleId: string | null;
    name: string;
    board: DeckBoard;
    quantity: number;
  }>;
  /** Sorted unique color letters among resolved commanders ∪ mainboard. */
  colors: readonly string[];
}

export interface BindingAttemptInput {
  family: BindingFamilyDefinition;
  candidate: ReadinessCandidateRecord;
  deck: BindingDeckSurfaceInput;
  evidence: ReadinessEvidenceInput;
  datasetId: string;
  datasetDigest: string;
}

export interface BindingAttempt {
  decision: BindingDecision;
  reasons: BindingDecisionReason[];
  proposal: BindingProposal | null;
}

/** Reason classes that route to explicit review instead of rejection. */
const REVIEW_REASON_CODES = new Set(['ambiguous-template', 'unverified-prerequisite']);

const ROLE_ORDER: Record<BindingRole, number> = {
  producer: 0,
  untapper: 1,
  payoff: 2,
  support: 3,
};

interface Piece {
  variantName: string;
  mustBeCommander: boolean;
  zoneLocations: string[];
  variantQuantity: number;
  oracleId: string | null;
  deckName: string | null;
  board: DeckBoard | null;
  available: number;
  entry: BindingFamilyDefinition['registry'][number] | null;
}

type RegistryEntry = NonNullable<Piece['entry']>;

type RequiredCard = ReadinessCandidateRecord['requiredCards'][number];

type DeckSlot = BindingDeckSurfaceInput['cards'][number];

interface FundingEvaluation {
  status: 'fundable' | 'board-dependent' | null;
  detail: string;
}

function reason(code: string, detail: string): BindingDecisionReason {
  return { code, detail };
}

function byCodeDetail(a: BindingDecisionReason, b: BindingDecisionReason): number {
  return compareStrings(a.code, b.code) || compareStrings(a.detail, b.detail);
}

/**
 * Proposes one family binding for one matched candidate. Collects every
 * deterministic finding, then decides: any rejection dominates, else any
 * review requirement yields `needs-review`, else a proposal is generated.
 */
export function proposeFamilyBinding(input: BindingAttemptInput): BindingAttempt {
  const family = bindingFamilyDefinitionSchema.parse(input.family);
  if (!ALLOWLISTED_BINDING_FAMILY_IDS.includes(family.familyId)) {
    return {
      decision: 'rejected',
      reasons: [
        reason(
          'unallowlisted-family',
          `family ${family.familyId} is not in the allowlist (${ALLOWLISTED_BINDING_FAMILY_IDS.join(', ')}); only reviewed families may propose`,
        ),
      ],
      proposal: null,
    };
  }

  const registry = new Map<string, RegistryEntry>();
  for (const entry of family.registry) {
    registry.set(nameKey(entry.name), entry);
  }
  const deckCards = new Map<string, DeckSlot[]>();
  for (const card of input.deck.cards) {
    if (card.oracleId === null) {
      continue;
    }
    const bucket = deckCards.get(card.oracleId);
    if (bucket === undefined) {
      deckCards.set(card.oracleId, [card]);
    } else {
      bucket.push(card);
    }
  }
  const unresolvedNames = new Set(
    input.deck.cards.filter((card) => card.oracleId === null).map((card) => nameKey(card.name)),
  );

  // Family relevance: at least one required piece must be a registry name.
  if (!input.candidate.requiredCards.some((card) => registry.has(nameKey(card.name)))) {
    return {
      decision: 'not-in-family',
      reasons: [
        reason(
          'not-in-family',
          `no required piece of variant ${input.candidate.variantId} matches the family's reviewed role registry`,
        ),
      ],
      proposal: null,
    };
  }

  const reasons: BindingDecisionReason[] = [];
  const pieces = resolveRequiredPieces(
    input.candidate.requiredCards,
    registry,
    deckCards,
    unresolvedNames,
    reasons,
  );
  // Role assignment: each required role is claimed by exactly one piece
  // that actually resolved into the deck. A piece found only on an illegal
  // board still claims its role (claim-then-check) so the zone reason is
  // precise; a piece that never resolved claims nothing.
  const { claims, supports } = assignRoles(pieces, reasons);
  reportUncoveredRoles(claims, pieces, family, reasons);
  reportMissingPieces(pieces, claims, unresolvedNames, reasons);
  reportUnsupportedSupportShape(claims, supports, reasons);
  if (supports.length > 4) {
    reasons.push(
      reason(
        'unsupported-handler-shape',
        `the existing strict handler row supports at most 4 supports; this binding claims ${String(supports.length)}`,
      ),
    );
  }
  // Template slots cannot be verified from a decklist and prerequisite prose
  // is carried, never interpreted: both need explicit review.
  collectReviewReasons(input.candidate, reasons);
  const funding = evaluateFunding(claims, input.deck.colors, reasons);
  // A fully bound loop whose recorded productive shape exercised supports
  // this binding lacks only repays its own untap cost: never fundable.
  const productivityGap = missingProductivitySupports(claims, supports, family, input.candidate);
  if (productivityGap !== null) {
    reasons.push(reason('restricted-mana-unfundable', productivityGap));
  }

  reasons.sort(byCodeDetail);
  if (reasons.some((entry) => !REVIEW_REASON_CODES.has(entry.code))) {
    return { decision: 'rejected', reasons, proposal: null };
  }
  if (reasons.length > 0) {
    return { decision: 'needs-review', reasons, proposal: null };
  }
  return {
    decision: 'proposed',
    reasons: [],
    proposal: buildProposal(input, family, claims, supports, funding.status, funding.detail),
  };
}

/**
 * Coalesces duplicate required identities (QUAL-SCR-012): the dataset may
 * list one card in several uses, and one physical copy serves them all, so
 * duplicates merge into one requirement (strongest quantity, union of the
 * listed zones) instead of producing duplicate role claims the strict
 * handler row cannot represent. Duplicates that disagree on commander
 * placement are a conflicting binding, not a merge.
 */
function coalesceRequiredCards(
  required: readonly RequiredCard[],
  reasons: BindingDecisionReason[],
): RequiredCard[] {
  const merged = new Map<string, RequiredCard>();
  for (const card of required) {
    const key = card.oracleId !== null ? `id:${card.oracleId}` : `name:${nameKey(card.name)}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, card);
      continue;
    }
    if (existing.mustBeCommander !== card.mustBeCommander) {
      reasons.push(
        reason(
          'conflicting-binding',
          `variant lists ${existing.name} twice with conflicting commander placement; the strict handler row binds one piece per identity`,
        ),
      );
    }
    merged.set(key, {
      ...existing,
      quantity: Math.max(existing.quantity, card.quantity),
      zoneLocations: [...new Set([...existing.zoneLocations, ...card.zoneLocations])].sort(
        compareStrings,
      ),
    });
  }
  return [...merged.values()];
}

/** Resolves every required variant piece against the deck surface. */
function resolveRequiredPieces(
  required: readonly RequiredCard[],
  registry: ReadonlyMap<string, RegistryEntry>,
  deckCards: ReadonlyMap<string, DeckSlot[]>,
  unresolvedNames: ReadonlySet<string>,
  reasons: BindingDecisionReason[],
): Piece[] {
  const pieces: Piece[] = [];
  for (const card of coalesceRequiredCards(required, reasons)) {
    const entry = registry.get(nameKey(card.name));
    if (card.oracleId === null) {
      reasons.push(
        reason(
          'unresolved-identity',
          `required piece ${card.name} has no oracle id in the dataset; its identity cannot be bound`,
        ),
      );
      pieces.push(unresolvedPiece(card, null, entry ?? null));
      continue;
    }
    const matches = deckCards.get(card.oracleId) ?? [];
    if (matches.length === 0) {
      if (unresolvedNames.has(nameKey(card.name))) {
        reasons.push(
          reason(
            'unresolved-identity',
            `a deck slot named ${card.name} could not be resolved to an oracle id; presence is unproven`,
          ),
        );
      }
      pieces.push(unresolvedPiece(card, card.oracleId, entry ?? null));
      continue;
    }
    pieces.push(resolveResolvedPiece(card, matches, entry ?? null, registry, reasons));
  }
  return pieces;
}

/** A piece that never resolved into the deck: nothing is claimed. */
function unresolvedPiece(
  card: RequiredCard,
  oracleId: string | null,
  entry: RegistryEntry | null,
): Piece {
  return {
    variantName: card.name,
    mustBeCommander: card.mustBeCommander,
    zoneLocations: card.zoneLocations,
    variantQuantity: card.quantity,
    oracleId,
    deckName: null,
    board: null,
    available: 0,
    entry,
  };
}

/** Resolves one required piece that has at least one resolved deck copy. */
function resolveResolvedPiece(
  card: RequiredCard,
  matches: readonly DeckSlot[],
  variantEntry: RegistryEntry | null,
  registry: ReadonlyMap<string, RegistryEntry>,
  reasons: BindingDecisionReason[],
): Piece {
  // Pick the copy the variant's placement requirement points at, then the
  // family's preferred boards (mainboard before command zone).
  const preference = card.mustBeCommander
    ? ['commanders', 'mainboard']
    : ['mainboard', 'commanders'];
  const row =
    preference
      .map((board) => matches.find((match) => match.board === board))
      .find((match) => match !== undefined) ?? matches[0]!;
  // Identity-first role binding (QUAL-SCR-011): the piece matched the deck
  // by its resolved Oracle id, so the reviewed registry entry travels with
  // the variant's identity; the deck-side canonical name only fills the gap
  // when the dataset named the piece differently. Raw display names are
  // carried as display data and never decide the binding.
  const registryEntry = variantEntry ?? registry.get(nameKey(row.name));
  if (registryEntry === undefined) {
    reasons.push(
      reason(
        'unallowlisted-piece',
        `${row.name} is not in the family's reviewed role registry; the allowlist is never extended by a proposal`,
      ),
    );
    return {
      variantName: card.name,
      mustBeCommander: card.mustBeCommander,
      zoneLocations: card.zoneLocations,
      variantQuantity: card.quantity,
      oracleId: card.oracleId,
      deckName: row.name,
      board: row.board,
      available: row.quantity,
      entry: null,
    };
  }
  const engineRole = registryEntry.roles.some((role) => role !== 'support');
  const legalQuantityBoards = card.mustBeCommander
    ? ['commanders']
    : engineRole
      ? ['mainboard']
      : ['mainboard', 'commanders'];
  const available = matches
    .filter((match) => legalQuantityBoards.includes(match.board))
    .reduce((sum, match) => sum + match.quantity, 0);
  reportZoneFindings(card, row, registryEntry, engineRole, legalQuantityBoards, available, reasons);
  return {
    variantName: card.name,
    mustBeCommander: card.mustBeCommander,
    zoneLocations: card.zoneLocations,
    variantQuantity: card.quantity,
    oracleId: card.oracleId,
    deckName: row.name,
    board: row.board,
    available,
    entry: registryEntry,
  };
}

/** Zone legality and quantity findings for one resolved piece. */
function reportZoneFindings(
  card: RequiredCard,
  row: DeckSlot,
  registryEntry: RegistryEntry,
  engineRole: boolean,
  legalQuantityBoards: readonly string[],
  available: number,
  reasons: BindingDecisionReason[],
): void {
  let zoneViolation = false;
  if (engineRole && row.board !== 'mainboard') {
    zoneViolation = true;
    reasons.push(
      row.board === 'commanders'
        ? reason(
            'disallowed-commander-zone',
            `${row.name} fills the ${registryEntry.roles.join('/')} role and must be a mainboard permanent; this revision holds it only in the command zone`,
          )
        : reason(
            'wrong-zone',
            `${row.name} appears only on the ${row.board} board; the family binds mainboard engine pieces`,
          ),
    );
  }
  if (card.mustBeCommander && row.board !== 'commanders') {
    zoneViolation = true;
    reasons.push(
      reason(
        'violated-commander-requirement',
        `variant requires ${card.name} in the command zone; this revision holds it on the ${row.board} board`,
      ),
    );
  }
  if (zoneViolation) {
    return;
  }
  const needed = Math.max(card.quantity, registryEntry.minQuantity);
  if (available < needed) {
    reasons.push(
      reason(
        'insufficient-quantity',
        `${row.name} needs ${String(needed)} cop(y/ies) on the ${legalQuantityBoards.join('/')} board; this revision holds ${String(available)}`,
      ),
    );
  }
  if (engineRole && !card.zoneLocations.includes('B')) {
    reasons.push(
      reason(
        'wrong-zone',
        `variant lists ${card.name} only in zones [${card.zoneLocations.join(', ')}]; the engine must function on the battlefield`,
      ),
    );
  }
  if (!engineRole && card.zoneLocations.every((zone) => zone !== 'B' && zone !== 'C')) {
    reasons.push(
      reason(
        'wrong-zone',
        `variant lists ${card.name} only in zones [${card.zoneLocations.join(', ')}]; the family binds battlefield or command-zone pieces`,
      ),
    );
  }
}

/** Claims each required role once; a second claimer is a conflict. */
function assignRoles(
  pieces: readonly Piece[],
  reasons: BindingDecisionReason[],
): { claims: Map<BindingRole, Piece>; supports: Piece[] } {
  const claims = new Map<BindingRole, Piece>();
  const supports: Piece[] = [];
  for (const piece of pieces) {
    if (piece.entry === null || piece.board === null) {
      continue;
    }
    for (const role of piece.entry.roles) {
      if (role === 'support') {
        supports.push(piece);
        continue;
      }
      const claimed = claims.get(role);
      if (claimed === undefined) {
        claims.set(role, piece);
      } else if (claimed !== piece) {
        reasons.push(
          reason(
            'conflicting-binding',
            `${piece.deckName ?? piece.variantName} claims the ${role} role already bound to ${claimed.deckName ?? claimed.variantName}; the existing handler row has exactly one ${role}`,
          ),
        );
      }
    }
  }
  return { claims, supports };
}

/** Uncovered required roles: one precise reason per role. */
function reportUncoveredRoles(
  claims: ReadonlyMap<BindingRole, Piece>,
  pieces: readonly Piece[],
  family: BindingFamilyDefinition,
  reasons: BindingDecisionReason[],
): void {
  for (const role of ['producer', 'untapper', 'payoff'] as const) {
    if (claims.has(role)) {
      continue;
    }
    const candidates = pieces
      .filter((piece) => piece.entry?.roles.includes(role) === true)
      .map((piece) => piece.variantName);
    const detail =
      role === 'payoff'
        ? candidates.length > 0
          ? `required payoff piece(s) ${candidates.join(', ')} are not bindable in this revision; ${family.payoffFamily} alone never terminates the pod`
          : `no piece of this variant can fill the payoff role; ${family.payoffFamily} alone never terminates the pod`
        : candidates.length > 0
          ? `required ${role} piece(s) ${candidates.join(', ')} are not bindable in this revision`
          : `no piece of this variant can fill the ${role} role`;
    reasons.push(reason(role === 'payoff' ? 'missing-payoff' : 'missing-engine', detail));
  }
}

/**
 * Required pieces that never landed in the deck: name what is missing,
 * unless an uncovered-role reason above already carries the piece. Every
 * absent required piece surfaces (QUAL-SCR-010): unresolved identities are
 * already reported, and a required piece outside the reviewed registry is
 * named instead of silently disappearing after primary role coverage.
 */
function reportMissingPieces(
  pieces: readonly Piece[],
  claims: ReadonlyMap<BindingRole, Piece>,
  unresolvedNames: ReadonlySet<string>,
  reasons: BindingDecisionReason[],
): void {
  for (const piece of pieces) {
    if (piece.board !== null) {
      continue;
    }
    const entry = piece.entry;
    if (entry === null) {
      if (piece.oracleId !== null && !unresolvedNames.has(nameKey(piece.variantName))) {
        reasons.push(
          reason(
            'unallowlisted-piece',
            `required piece ${piece.variantName} is absent from this revision and is not in the family's reviewed role registry; the binding cannot account for it`,
          ),
        );
      }
      continue; // unresolved identity (already reported) or unallowlisted
    }
    if (piece.oracleId === null) {
      continue; // unresolved identity (already reported)
    }
    if (entry.roles.some((role) => role !== 'support' && !claims.has(role))) {
      continue; // the uncovered-role reason already names this piece
    }
    if (entry.roles.includes('support')) {
      reasons.push(
        reason(
          'missing-support',
          `required support piece ${piece.variantName} is absent from this revision`,
        ),
      );
      continue;
    }
    reasons.push(
      reason(
        'missing-piece',
        `variant requires ${piece.variantName}, which this revision does not contain`,
      ),
    );
  }
}

/**
 * Support-shape facts the strict Java handler row cannot represent
 * (ManaLoopRecipe rejects supports equal to the producer/untapper/payoff and
 * duplicate support names before a recipe row can load).
 */
function reportUnsupportedSupportShape(
  claims: ReadonlyMap<BindingRole, Piece>,
  supports: readonly Piece[],
  reasons: BindingDecisionReason[],
): void {
  const seen = new Map<string, number>();
  for (const piece of supports) {
    const name = piece.deckName ?? piece.variantName;
    for (const role of ['producer', 'untapper', 'payoff'] as const) {
      if (claims.get(role) === piece) {
        reasons.push(
          reason(
            'unsupported-handler-shape',
            `the strict handler row cannot list ${name} as both the ${role} and a support`,
          ),
        );
      }
    }
    seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  for (const [name, count] of [...seen.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    if (count > 1) {
      reasons.push(
        reason(
          'unsupported-handler-shape',
          `the strict handler row binds each support once; ${name} is claimed ${String(count)} times`,
        ),
      );
    }
  }
}

/**
 * Productivity validation (QUAL-SCR-009): the recorded productive shape for
 * the bound producer/untapper pair exercised specific supports. Without them
 * the loop's produced mana only repays its own untap cost, so the binding
 * cannot claim to fund the payoff. Template-dependent lines have no
 * established untap mechanism and stay with their explicit review instead.
 */
function missingProductivitySupports(
  claims: ReadonlyMap<BindingRole, Piece>,
  supports: readonly Piece[],
  family: BindingFamilyDefinition,
  candidate: ReadinessCandidateRecord,
): string | null {
  if (candidate.templates.length > 0) {
    return null;
  }
  const producerEntry = claims.get('producer')?.entry ?? null;
  const untapperEntry = claims.get('untapper')?.entry ?? null;
  if (producerEntry === null || untapperEntry === null) {
    return null;
  }
  const shape = family.evidenceShapes.find(
    (shapeCandidate) =>
      shapeCandidate.producer === producerEntry.name &&
      shapeCandidate.untapper === untapperEntry.name,
  );
  if (shape === undefined || shape.supportsExercised.length === 0) {
    return null;
  }
  const bound = [
    ...new Set(
      supports
        .map((piece) => piece.entry?.name)
        .filter((name): name is string => name !== undefined),
    ),
  ].sort(compareStrings);
  const missing = shape.supportsExercised.filter((name) => !bound.includes(name));
  if (missing.length === 0) {
    return null;
  }
  return (
    `the bound loop's produced mana only repays its own untap cost: the recorded productive ` +
    `${producerEntry.name} shape requires support ${missing.join(', ')}; this binding binds ` +
    `${bound.length === 0 ? 'no supports' : bound.join(', ')}`
  );
}

/** Findings that route to explicit review instead of rejection. */
function collectReviewReasons(
  candidate: ReadinessCandidateRecord,
  reasons: BindingDecisionReason[],
): void {
  // Template slots cannot be verified from a decklist: explicit review.
  if (candidate.templates.length > 0) {
    reasons.push(
      reason(
        'ambiguous-template',
        `${String(candidate.templates.length)} template slot(s) cannot be verified from a decklist; resolving them needs explicit review`,
      ),
    );
  }
  // Prerequisite prose is carried, never interpreted; unverified prose needs
  // explicit review before any proposal could ever be considered.
  for (const prerequisite of candidate.prerequisites) {
    reasons.push(
      reason(
        'unverified-prerequisite',
        `prerequisite "${prerequisite}" is carried unchanged; the binder cannot verify prose game-state conditions`,
      ),
    );
  }
}

/**
 * Funding: the bound loop must be able to pay its own activations and the
 * payoff's cost class from the mana its registered pieces can produce.
 */
function evaluateFunding(
  claims: ReadonlyMap<BindingRole, Piece>,
  deckColors: readonly string[],
  reasons: BindingDecisionReason[],
): FundingEvaluation {
  const producer = claims.get('producer');
  const untapper = claims.get('untapper');
  const payoff = claims.get('payoff');
  if (producer === undefined || untapper === undefined || payoff === undefined) {
    return { status: null, detail: '' };
  }
  const neededSymbols = new Set<string>();
  let neededGeneric = 0;
  for (const piece of [untapper, payoff]) {
    if (piece.entry !== null && piece.entry.untapActivation !== null) {
      for (const symbol of piece.entry.untapActivation.symbols) {
        neededSymbols.add(symbol);
      }
      neededGeneric += piece.entry.untapActivation.generic;
    }
  }
  const productions = producer.entry?.produces ?? [];
  const coverage = coverNeededMana(neededSymbols, neededGeneric, productions, deckColors);
  if (coverage.uncovered.length > 0) {
    reasons.push(
      reason(
        'restricted-mana-unfundable',
        `the bound loop's mana cannot fund its activations: ${coverage.uncovered.join(', ')} cannot be paid by ${producer.deckName ?? producer.variantName}'s production`,
      ),
    );
    return { status: null, detail: '' };
  }
  const detail = coverage.boardDependent
    ? `decklist-level funding holds: ${producer.deckName} can produce the needed mana from colors among controlled permanents; runtime board state governs`
    : `the loop produces the mana its own activations and the payoff need`;
  return { status: coverage.boardDependent ? 'board-dependent' : 'fundable', detail };
}

/** Symbol-by-symbol coverage of the needed mana by the producer's output. */
function coverNeededMana(
  neededSymbols: ReadonlySet<string>,
  neededGeneric: number,
  productions: RegistryEntry['produces'],
  deckColors: readonly string[],
): { uncovered: string[]; boardDependent: boolean } {
  const uncovered: string[] = [];
  let boardDependent = false;
  let producedAnything = false;
  for (const production of productions) {
    producedAnything = true;
    if (production.scope === 'colorsAmongControlledPermanents') {
      boardDependent = true;
    }
  }
  for (const symbol of [...neededSymbols].sort(compareStrings)) {
    let covered = false;
    for (const production of productions) {
      if (!production.symbols.includes(symbol)) {
        continue;
      }
      if (production.scope === 'always') {
        covered = true;
      } else if (deckColors.includes(symbol)) {
        covered = true;
        boardDependent = true;
      }
    }
    if (!covered) {
      uncovered.push(`{${symbol}}`);
    }
  }
  if (neededGeneric > 0 && !producedAnything) {
    uncovered.push(`{${String(neededGeneric)}} generic`);
  }
  return { uncovered, boardDependent };
}

function buildProposal(
  input: BindingAttemptInput,
  family: BindingFamilyDefinition,
  claims: ReadonlyMap<BindingRole, Piece>,
  supports: readonly Piece[],
  fundingStatus: 'fundable' | 'board-dependent' | null,
  fundingDetail: string,
): BindingProposal {
  const warnings: string[] = [];
  const roles: BindingProposalRole[] = [];
  const claimList = [...claims.entries()].sort((a, b) => ROLE_ORDER[a[0]] - ROLE_ORDER[b[0]]);
  for (const [role, piece] of claimList) {
    pushRole(roles, role, piece, warnings);
  }
  const sortedSupports = [...supports].sort((a, b) =>
    compareStrings(a.deckName ?? a.variantName, b.deckName ?? b.variantName),
  );
  for (const piece of sortedSupports) {
    pushRole(roles, 'support', piece, warnings);
  }

  const evidenceRows: BindingProposal['fixtureEvidence'] = [];
  const producerPiece = claims.get('producer');
  const untapperPiece = claims.get('untapper');
  const shape =
    producerPiece?.entry !== undefined &&
    producerPiece.entry !== null &&
    untapperPiece?.entry !== undefined &&
    untapperPiece.entry !== null
      ? family.evidenceShapes.find(
          (candidate) =>
            candidate.producer === producerPiece.entry?.name &&
            candidate.untapper === untapperPiece.entry?.name,
        )
      : undefined;
  if (shape === undefined) {
    warnings.push(
      'no recorded fixture evidence covers this bound combination yet; the proposal stays pending until evidence exists',
    );
  } else {
    collectFixtureEvidence(input, family, shape, sortedSupports, evidenceRows, warnings);
  }
  const evidenceState =
    evidenceRows.length > 0 &&
    evidenceRows.every((row) => row.kind !== 'positive' || row.state === 'recorded-passed')
      ? 'recorded'
      : 'pending';

  return {
    schemaVersion: 1,
    familyId: family.familyId,
    allowlistVersion: family.allowlistVersion,
    taxonomyVersion: family.taxonomyVersion,
    loopFamily: family.loopFamily,
    payoffFamily: family.payoffFamily,
    handlerFamily: family.handlerFamily,
    javaHandlers: [...family.javaHandlers],
    status: 'proposed',
    executable: false,
    reviewed: false,
    target: {
      deckId: input.deck.deckId,
      revisionId: input.deck.revisionId,
      functionalHash: input.deck.functionalHash,
      variantId: input.candidate.variantId,
      comboId: input.candidate.comboId,
      sourceUrl: input.candidate.sourceUrl,
      datasetId: input.datasetId,
      datasetDigest: input.datasetDigest,
    },
    roles,
    resources: {
      manaNeeded: input.candidate.manaNeeded,
      funding: {
        status: fundingStatus ?? 'fundable',
        detail: fundingDetail === '' ? 'the loop funds its own activations' : fundingDetail,
      },
    },
    prerequisites: [...input.candidate.prerequisites],
    fixtureEvidence: evidenceRows,
    evidenceState,
    warnings,
  };
}

/** Resolves the bound shape's recorded fixtures against the loaded evidence. */
function collectFixtureEvidence(
  input: BindingAttemptInput,
  family: BindingFamilyDefinition,
  shape: BindingFamilyDefinition['evidenceShapes'][number],
  sortedSupports: readonly Piece[],
  evidenceRows: BindingProposal['fixtureEvidence'],
  warnings: string[],
): void {
  for (const fixture of [...shape.fixtures].sort((a, b) => compareStrings(a.fixture, b.fixture))) {
    const recorded =
      input.evidence.state === 'loaded' && input.evidence.fixtures !== null
        ? input.evidence.fixtures.get(fixture.fixture)
        : undefined;
    const row =
      recorded === undefined
        ? input.evidence.state === 'loaded'
          ? { state: 'not-in-evidence' as const, status: null }
          : { state: 'evidence-unavailable' as const, status: null }
        : recorded.status === 'passed'
          ? { state: 'recorded-passed' as const, status: recorded.status }
          : { state: 'recorded-not-passed' as const, status: recorded.status };
    evidenceRows.push({ fixture: fixture.fixture, kind: fixture.kind, ...row });
    if (row.state === 'recorded-not-passed') {
      warnings.push(
        `fixture ${fixture.fixture} is recorded as ${String(row.status)} in the loaded evidence`,
      );
    }
  }
  const boundSupports = sortedSupports.map((piece) => piece.deckName ?? piece.variantName);
  const exercised = [...shape.supportsExercised].sort(compareStrings);
  if (boundSupports.join('\u0000') !== exercised.join('\u0000')) {
    warnings.push(
      `recorded evidence for this shape exercised supports [${exercised.join(', ') || 'none'}]; this binding binds [${boundSupports.join(', ') || 'none'}]`,
    );
  }
}

function pushRole(
  roles: BindingProposalRole[],
  role: BindingRole,
  piece: Piece,
  warnings: string[],
): void {
  if (piece.oracleId === null || piece.deckName === null || piece.board === null) {
    return;
  }
  if (piece.variantName !== piece.deckName) {
    warnings.push(
      `dataset names this piece ${piece.variantName}; this revision displays it as ${piece.deckName}`,
    );
  }
  roles.push({
    role,
    oracleId: piece.oracleId,
    name: piece.deckName,
    quantity: Math.max(piece.variantQuantity, piece.entry?.minQuantity ?? 1),
    board: piece.board === 'commanders' ? 'commanders' : 'mainboard',
    mustBeCommander: piece.mustBeCommander,
    zoneLocations: [...piece.zoneLocations],
  });
}
