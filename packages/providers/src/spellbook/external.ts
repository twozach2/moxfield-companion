import { z } from 'zod';
import {
  policyBlocked,
  providerInvalidInput,
  providerNotFound,
  rateLimited,
  schemaMismatch,
  transient,
} from '../errors.js';
import { spellbookVariantSchema } from './schemas.js';
import { deriveComboId } from './adapter.js';
import type { NormalizedComboVariant } from '@moxfield-companion/contracts';

/**
 * Opt-in external analysis (PLAN.md §11): the deck list itself is the only
 * payload — card names and quantities, never usernames, deck URLs,
 * comments or collection identity. The caller must have explicit user
 * opt-in for each query and caches results by functional hash, catalog
 * version and provider version (PLAN.md §11's caching rule).
 *
 * Endpoint verified against the live OpenAPI schema on 2026-12-20:
 * POST /estimate-bracket/ with {main, commanders}; the response carries the
 * bracket tag plus every relevant combo in the standard variant shape.
 */

export const SPELLBOOK_API_URL = 'https://backend.commanderspellbook.com';
export const SPELLBOOK_EXTERNAL_PROVIDER_VERSION = 'spellbook-estimate-bracket:v1';

export const estimateBracketResponseSchema = z.looseObject({
  bracketTag: z.string().nullable().optional(),
  combos: z
    .array(
      z.looseObject({
        combo: spellbookVariantSchema,
        relevant: z.boolean().nullable().optional(),
        borderlineRelevant: z.boolean().nullable().optional(),
        arguablyTwoCard: z.boolean().nullable().optional(),
        definitelyTwoCard: z.boolean().nullable().optional(),
      }),
    )
    .optional(),
});

export interface EstimateBracketCard {
  card: string;
  quantity: number;
}

export interface EstimateBracketDeck {
  main: EstimateBracketCard[];
  commanders: EstimateBracketCard[];
}

export interface EstimateBracketRelevance {
  relevant: boolean;
  borderlineRelevant: boolean;
  arguablyTwoCard: boolean;
  definitelyTwoCard: boolean;
}

export interface EstimateBracketResult {
  bracketTag: string | null;
  variants: NormalizedComboVariant[];
  relevance: Map<string, EstimateBracketRelevance>;
  relevantCount: number;
}

/** Parse (and schema-check) an estimate-bracket response body. */
export function parseEstimateBracketResponse(body: string): EstimateBracketResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw schemaMismatch(
      `spellbook estimate-bracket response is not JSON: ${(error as Error).message}`,
    );
  }
  const check = estimateBracketResponseSchema.safeParse(parsed);
  if (!check.success) {
    throw schemaMismatch(
      `spellbook estimate-bracket response fails schema: ${check.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join('.') || '(root)')
        .join(', ')}`,
    );
  }
  const relevance = new Map<string, EstimateBracketRelevance>();
  const variants: NormalizedComboVariant[] = [];
  let relevantCount = 0;
  for (const entry of check.data.combos ?? []) {
    const combo = entry.combo;
    const flags: EstimateBracketRelevance = {
      relevant: entry.relevant ?? false,
      borderlineRelevant: entry.borderlineRelevant ?? false,
      arguablyTwoCard: entry.arguablyTwoCard ?? false,
      definitelyTwoCard: entry.definitelyTwoCard ?? false,
    };
    relevance.set(combo.id, flags);
    if (flags.relevant) {
      relevantCount += 1;
    }
    variants.push({
      id: combo.id,
      comboId: deriveComboId(combo.id),
      status: combo.status,
      uses: (combo.uses ?? []).map((use) => ({
        cardId: use.card.id,
        cardName: use.card.name,
        oracleId: use.card.oracleId ?? null,
        quantity: use.quantity ?? 1,
        zoneLocations: use.zoneLocations ?? [],
        mustBeCommander: use.mustBeCommander ?? false,
        usedFace: use.usedFace ?? null,
        battlefieldCardState: use.battlefieldCardState ?? null,
        exileCardState: use.exileCardState ?? null,
        libraryCardState: use.libraryCardState ?? null,
        graveyardCardState: use.graveyardCardState ?? null,
      })),
      requires: (combo.requires ?? []).map((requirement) => ({
        templateId: requirement.template.id,
        name: requirement.template.name,
        scryfallQuery: requirement.template.scryfallQuery ?? null,
        quantity: requirement.quantity ?? 1,
        zoneLocations: requirement.zoneLocations ?? [],
        mustBeCommander: requirement.mustBeCommander ?? false,
      })),
      produces: (combo.produces ?? []).map((produced) => ({
        featureId: produced.feature.id,
        name: produced.feature.name,
        uncountable: produced.feature.uncountable ?? null,
        status: produced.feature.status ?? null,
        quantity: produced.quantity ?? 1,
      })),
      ofIds: (combo.of ?? []).map((item) => item.id),
      includesIds: (combo.includes ?? []).map((item) => item.id),
      identity: combo.identity ?? null,
      manaNeeded: combo.manaNeeded ?? null,
      manaValueNeeded: combo.manaValueNeeded ?? null,
      easyPrerequisites: combo.easyPrerequisites ?? null,
      notablePrerequisites: combo.notablePrerequisites ?? null,
      description: combo.description ?? null,
      notes: combo.notes ?? null,
      popularity: combo.popularity ?? null,
      salt: combo.salt === null || combo.salt === undefined ? null : String(combo.salt),
      saltVoteCount: combo.saltVoteCount ?? null,
      spoiler: combo.spoiler ?? false,
      bracketTag: combo.bracketTag ?? null,
      commanderLegal: combo.legalities?.commander ?? null,
    });
  }
  return {
    bracketTag: check.data.bracketTag ?? null,
    variants,
    relevance,
    relevantCount,
  };
}

export interface EstimateBracketOutcome {
  result: EstimateBracketResult;
  /** The exact response body, for the local disclosure cache. */
  rawBody: string;
}

/**
 * Submit a minimal deck list for external combo analysis. Guardrails mirror
 * the bulk downloader: hard timeout, no redirects for POST, mapped error
 * kinds, and schema validation that quarantines drift instead of guessing.
 */
export async function estimateBracket(
  fetchImpl: typeof fetch,
  config: { apiUrl: string; userAgent: string; timeoutMs: number },
  deck: EstimateBracketDeck,
): Promise<EstimateBracketOutcome> {
  const url = `${config.apiUrl.replace(/\/$/, '')}/estimate-bracket/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'user-agent': config.userAgent,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        main: deck.main,
        commanders: deck.commanders,
      }),
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (cause) {
    throw transient(`spellbook estimate-bracket request failed: ${(cause as Error).message}`, {
      cause,
    });
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 404) {
    throw providerNotFound('spellbook estimate-bracket endpoint not found');
  }
  if (response.status === 429) {
    const header = response.headers.get('retry-after');
    const seconds = header === null ? null : Number.parseInt(header, 10);
    throw rateLimited(
      'spellbook rate limited the estimate-bracket request',
      Number.isNaN(seconds) ? null : seconds,
    );
  }
  if (response.status === 400) {
    throw providerInvalidInput('spellbook rejected the submitted deck list (status 400)');
  }
  if (response.status >= 300 && response.status < 400) {
    throw policyBlocked('refusing to follow a redirect on an external deck-list submission');
  }
  if (response.status !== 200) {
    throw transient(`spellbook estimate-bracket returned status ${response.status}`);
  }
  const rawBody = await response.text();
  return { result: parseEstimateBracketResponse(rawBody), rawBody };
}
