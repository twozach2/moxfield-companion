import { invalidInput } from '@moxfield-companion/domain';

/**
 * Strict pilot recipe TSV syntax and focal applicability (QUAL-SCR-014).
 * This is a byte-for-byte TS mirror of the rules the pinned Java launcher
 * applies — `companion.forgepilot.ManaLoopRecipe.loadFile` for the binding
 * syntax and `PilotMatch.selectPlans` for the deck-match filters — so a
 * recipe file is validated at enqueue time instead of failing inside a
 * started Java worker. This is a validator, not an executor: it never
 * interprets recipe semantics, builds plans, or runs anything.
 */

/** One mana-loop recipe row (`id  producer  untapper  payoff [supports]`). */
export interface PilotManaRecipe {
  id: string;
  producer: string;
  untapper: string;
  payoff: string;
  supports: readonly string[];
}

/** One `@recast`/`@recast-damage`/`@life-recast` row (id + pieces). */
export interface PilotTaggedRecipe {
  id: string;
  pieces: readonly string[];
}

/** One `@persist-*` row (creature + outlet + support). */
export interface PilotPersistRecipe {
  id: string;
  creature: string;
  outlet: string;
  support: string;
  tutors: boolean;
  damage: boolean;
}

/** One `@sac-drain` row (id + pieces). */
export interface PilotSacDrainRecipe {
  id: string;
  pieces: readonly string[];
}

/** One native-payoff row (tag + pieces). */
export interface PilotNativeRecipe {
  tag: string;
  pieces: readonly string[];
}

/** A fully parsed recipe file, grouped the way the launcher selects plans. */
export interface PilotRecipes {
  mana: PilotManaRecipe[];
  top: PilotTaggedRecipe[];
  persist: PilotPersistRecipe[];
  sacDrain: PilotSacDrainRecipe[];
  nativePayoffs: PilotNativeRecipe[];
  stockFirst: boolean;
}

const MAX_RECIPES = 16;
const MAX_SUPPORTS = 4;

/** Tags the launcher treats as top-recast rows; `@recast-damage` takes 4 pieces. */
const TOP_TAGS = new Set(['@recast', '@recast-damage', '@life-recast']);
/** Tags the launcher treats as persist-mill rows (id + creature + outlet + support). */
const PERSIST_TAGS = new Set(['@persist-mill', '@persist-mill-tutors', '@persist-damage']);
const SAC_DRAIN_TAG = '@sac-drain';

/** Native payoff tags and their piece counts (id excluded). */
const NATIVE_TAGS: Record<string, number> = {
  '@life-feedback': 2,
  '@draw-damage': 2,
  '@copy-drain': 2,
  '@counter-turn': 2,
  '@treasure-win': 2,
  '@staff-mana': 2,
  '@blink-mana': 2,
  '@flicker-mana': 3,
  '@upkeep-recur': 2,
  '@grave-drain': 3,
  '@tap-treasure': 3,
  '@combat-mana': 2,
  '@ripple-combat': 3,
  '@clone-damage': 3,
  '@token-combat': 2,
  '@spell-copy': 2,
  '@token-mana': 2,
  '@land-replay': 2,
  '@etb-persist': 3,
  '@etb-blink': 3,
  '@escape-storm': 3,
  '@evolve-drain': 3,
};

/** Native modes whose first piece may sit on the commander board. */
const NATIVE_COMMANDER_FIRST = new Set([
  '@upkeep-recur',
  '@tap-treasure',
  '@ripple-combat',
  '@token-mana',
  '@etb-persist',
  '@etb-blink',
]);

function cardName(value: string): boolean {
  // Java: non-blank, ≤160 chars, already stripped, no ISO control chars.
  return (
    value.trim() !== '' &&
    value.length <= 160 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  );
}

function validId(raw: string, ids: Set<string>): boolean {
  // Java: regex match AND first-time registration in the id set.
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,95}$/.test(raw)) return false;
  if (ids.has(raw)) return false;
  ids.add(raw);
  return true;
}

function allCardNames(values: readonly string[]): boolean {
  return values.every(cardName);
}

function distinctCount(values: readonly string[]): number {
  return new Set(values).size;
}

/**
 * Parses a recipe TSV under the exact `ManaLoopRecipe.loadFile` rules.
 * Throws `invalidInput` with the Java error text plus the failing line so
 * the enqueue refusal names the same defect the launcher would.
 */
export function parsePilotRecipes(text: string): PilotRecipes {
  const recipes = new PilotRecipeAccumulator();
  const lines = text.split(/\r\n|\n|\r/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === '' || line.startsWith('#')) continue;
    recipes.consume(line, index + 1);
  }
  return recipes.finish();
}

class PilotRecipeAccumulator {
  private readonly ids = new Set<string>();
  private readonly mana: PilotManaRecipe[] = [];
  private readonly top: PilotTaggedRecipe[] = [];
  private readonly persist: PilotPersistRecipe[] = [];
  private readonly sacDrain: PilotSacDrainRecipe[] = [];
  private readonly nativePayoffs: PilotNativeRecipe[] = [];
  private stockFirst = false;

  consume(line: string, lineNumber: number): void {
    const fields = line.split('\t');
    if (fields[0] === '@strategy') {
      this.consumeStrategy(fields, lineNumber);
      return;
    }
    if (this.ids.size === MAX_RECIPES) throw invalidInput('Too many pilot recipes');
    if (fields[0] !== undefined && fields[0] in NATIVE_TAGS) {
      this.consumeNative(fields, lineNumber);
      return;
    }
    const tag = fields[0];
    if (
      tag !== undefined &&
      (TOP_TAGS.has(tag) || PERSIST_TAGS.has(tag) || tag === SAC_DRAIN_TAG)
    ) {
      this.consumeTagged(fields, tag, lineNumber);
      return;
    }
    this.consumeMana(fields, lineNumber);
  }

  /** `@strategy` rows: the stock-first flag, exactly once, value fixed. */
  private consumeStrategy(fields: string[], lineNumber: number): void {
    if (this.stockFirst || fields.length !== 2 || fields[1] !== 'stock-first') {
      throw invalidInput(`Invalid strategy at line ${String(lineNumber)}`);
    }
    this.stockFirst = true;
  }

  /** Native payoff rows: tag-arity pieces, unique id, distinct card names. */
  private consumeNative(fields: string[], lineNumber: number): void {
    const tag = fields[0]!;
    const arity = NATIVE_TAGS[tag]! + 2;
    const pieces = fields.slice(2);
    if (!this.validTaggedRow(fields, pieces, arity)) {
      throw invalidInput(`Invalid ${tag} recipe at line ${String(lineNumber)}`);
    }
    this.nativePayoffs.push({ tag, pieces });
  }

  /** Recast/persist/sac-drain rows routed by their tag family. */
  private consumeTagged(fields: string[], tag: string, lineNumber: number): void {
    const arity = tag === '@recast-damage' ? 6 : 5;
    const pieces = fields.slice(2);
    if (!this.validTaggedRow(fields, pieces, arity)) {
      throw invalidInput(`Invalid ${tag} recipe at line ${String(lineNumber)}`);
    }
    if (TOP_TAGS.has(tag)) {
      this.top.push({ id: fields[1]!, pieces });
    } else if (tag === SAC_DRAIN_TAG) {
      this.sacDrain.push({ id: fields[1]!, pieces });
    } else {
      this.persist.push({
        id: fields[1]!,
        creature: pieces[0]!,
        outlet: pieces[1]!,
        support: pieces[2]!,
        tutors: tag === '@persist-mill-tutors',
        damage: tag === '@persist-damage',
      });
    }
  }

  /** Shared arity/id/card-name/distinct-piece validation for tagged rows. */
  private validTaggedRow(
    fields: readonly string[],
    pieces: readonly string[],
    arity: number,
  ): boolean {
    return (
      fields.length === arity &&
      fields[1] !== undefined &&
      validId(fields[1], this.ids) &&
      allCardNames(pieces) &&
      distinctCount(pieces) === arity - 2
    );
  }

  /** Mana rows: id, producer, untapper, payoff, optional distinct supports. */
  private consumeMana(fields: string[], lineNumber: number): void {
    if (
      fields.length < 4 ||
      fields.length > 5 ||
      fields[0] === undefined ||
      !validId(fields[0], this.ids) ||
      !cardName(fields[1] ?? '') ||
      !cardName(fields[2] ?? '') ||
      !cardName(fields[3] ?? '') ||
      fields[3] === fields[1] ||
      fields[3] === fields[2]
    ) {
      throw invalidInput(`Invalid mana recipe at line ${String(lineNumber)}`);
    }
    const supports = fields.length === 5 ? this.parseSupports(fields, lineNumber) : [];
    this.mana.push({
      id: fields[0],
      producer: fields[1]!,
      untapper: fields[2]!,
      payoff: fields[3]!,
      supports,
    });
  }

  /** `;`-separated supports: card names, distinct, disjoint from the trio. */
  private parseSupports(fields: string[], lineNumber: number): string[] {
    const supports = new Set<string>();
    for (const support of (fields[4] ?? '').split(';')) {
      if (
        !cardName(support) ||
        support === fields[1] ||
        support === fields[2] ||
        support === fields[3] ||
        supports.has(support)
      ) {
        throw invalidInput(`Invalid mana recipe support at line ${String(lineNumber)}`);
      }
      supports.add(support);
      if (supports.size > MAX_SUPPORTS) {
        throw invalidInput(`Invalid mana recipe support at line ${String(lineNumber)}`);
      }
    }
    return [...supports];
  }

  finish(): PilotRecipes {
    if (this.ids.size === 0) throw invalidInput('Pilot recipe file is empty');
    return {
      mana: this.mana,
      top: this.top,
      persist: this.persist,
      sacDrain: this.sacDrain,
      nativePayoffs: this.nativePayoffs,
      stockFirst: this.stockFirst,
    };
  }
}

/** A deck's playable card names, split the way the launcher reads decks. */
export interface PilotDeckNames {
  /** Every mainboard card name (the `.dck` `[Main]` section). */
  mainboard: ReadonlySet<string>;
  /** Every commander card name (the `.dck` `[Commander]` section). */
  commanders: ReadonlySet<string>;
}

function manaMatchesDeck(recipe: PilotManaRecipe, deck: PilotDeckNames): boolean {
  return (
    deck.mainboard.has(recipe.producer) &&
    deck.mainboard.has(recipe.untapper) &&
    deck.mainboard.has(recipe.payoff) &&
    recipe.supports.every((support) => deck.mainboard.has(support) || deck.commanders.has(support))
  );
}

function piecesInMain(pieces: readonly string[], deck: PilotDeckNames): boolean {
  return pieces.every((piece) => deck.mainboard.has(piece));
}

function nativeMatchesDeck(recipe: PilotNativeRecipe, deck: PilotDeckNames): boolean {
  if (NATIVE_COMMANDER_FIRST.has(recipe.tag)) {
    return (
      recipe.pieces.slice(1).every((piece) => deck.mainboard.has(piece)) &&
      (deck.mainboard.has(recipe.pieces[0] ?? '') || deck.commanders.has(recipe.pieces[0] ?? ''))
    );
  }
  if (recipe.tag === '@clone-damage') {
    return (
      deck.mainboard.has(recipe.pieces[2] ?? '') &&
      (deck.mainboard.has(recipe.pieces[0] ?? '') || deck.commanders.has(recipe.pieces[0] ?? '')) &&
      (deck.mainboard.has(recipe.pieces[1] ?? '') || deck.commanders.has(recipe.pieces[1] ?? ''))
    );
  }
  return piecesInMain(recipe.pieces, deck);
}

/**
 * Counts the rows the launcher's `selectPlans` would accept for this deck:
 * a supplied recipe file is usable only when at least one row matches the
 * focal mainboard (with the launcher's commander-board allowances).
 */
export function countDeckMatchingRecipes(recipes: PilotRecipes, deck: PilotDeckNames): number {
  let matching = recipes.mana.filter((recipe) => manaMatchesDeck(recipe, deck)).length;
  matching += recipes.top.filter((recipe) => piecesInMain(recipe.pieces, deck)).length;
  matching += recipes.persist.filter(
    (recipe) =>
      deck.mainboard.has(recipe.creature) &&
      deck.mainboard.has(recipe.outlet) &&
      (deck.mainboard.has(recipe.support) || deck.commanders.has(recipe.support)),
  ).length;
  matching += recipes.sacDrain.filter((recipe) => piecesInMain(recipe.pieces, deck)).length;
  matching += recipes.nativePayoffs.filter((recipe) => nativeMatchesDeck(recipe, deck)).length;
  return matching;
}
