import fs from 'node:fs';
import {
  schemaMismatch,
  providerNotFound,
  rateLimited,
  transient,
  policyBlocked,
} from '../errors.js';
import { SPELLBOOK_API_URL } from './external.js';
import {
  spellbookAliasSchema,
  spellbookVariantSchema,
  type NormalizedComboAlias,
  type NormalizedComboVariant,
  type SpellbookVariantInput,
} from './schemas.js';

/**
 * Commander Spellbook provider (PLAN.md §11, M7). The provider ships the
 * bulk-variant document downloader plus normalizers; it performs no I/O on
 * its own — the caller injects `fetch` and opens the file streams, which
 * keeps tests fully offline on synthetic fixtures.
 *
 * API etiquette (verified against the live OpenAPI schema on 2026-12-20):
 * name the service in the User-Agent header, prefer the bulk document over
 * paginated exports, and stay far below 80 requests/minute — the bulk
 * document is one request per sync.
 */

export const SPELLBOOK_BULK_URL = 'https://json.commanderspellbook.com/variants.json.gz';
export const SPELLBOOK_SITE_URL = 'https://commanderspellbook.com';
/** Provider ceiling from the live API documentation (80/min). */
export const SPELLBOOK_MAX_REQUESTS_PER_MINUTE = 80;
/** Safety cap on streamed download bytes (live doc: 34 MB gz / 812 MB raw as of 2026-12-20). */
export const SPELLBOOK_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

export interface SpellbookAdapterConfig {
  /** Bulk dataset origin (json.commanderspellbook.com). */
  baseUrl: string;
  /** REST API origin for opt-in external analysis (backend.commanderspellbook.com). */
  apiUrl: string;
  userAgent: string;
  timeoutMs: number;
}

export function validateSpellbookBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw policyBlocked(`spellbook base URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw policyBlocked('spellbook base URL must use https');
  }
  return url.toString();
}

export function spellbookAdapterConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SpellbookAdapterConfig | null {
  const enabled = (env.SPELLBOOK_ENABLED ?? '').trim().toLowerCase() === 'true';
  if (!enabled) {
    return null;
  }
  const baseUrlRaw = (env.SPELLBOOK_BASE_URL ?? '').trim() || SPELLBOOK_BULK_URL;
  return {
    baseUrl: validateSpellbookBaseUrl(baseUrlRaw),
    apiUrl: validateSpellbookBaseUrl((env.SPELLBOOK_API_URL ?? '').trim() || SPELLBOOK_API_URL),
    userAgent:
      (env.SPELLBOOK_USER_AGENT ?? '').trim() ||
      'moxfield-companion (personal read-only companion; github.com/twozach/moxfield-companion)',
    timeoutMs: Number.parseInt(env.SPELLBOOK_TIMEOUT_MS ?? '60000', 10) || 60000,
  };
}

/**
 * The variant id embeds the site combo id as its first dash segment
 * ("765-1315-6871-7115" belongs to combo 765; verified against the live
 * dataset and the aliases structure). Non-conforming ids degrade to the
 * full id so a provider format change degrades gracefully, not silently.
 */
export function deriveComboId(variantId: string): string {
  const first = variantId.split('-')[0] ?? variantId;
  return /^\d+$/.test(first) ? first : variantId;
}

export function spellbookComboUrl(comboId: string): string {
  return `${SPELLBOOK_SITE_URL}/combo/${comboId}/`;
}

/** Map a raw bulk variant to the normalized storage shape (fail-closed). */
export function normalizeSpellbookVariant(raw: unknown): NormalizedComboVariant {
  const check = spellbookVariantSchema.safeParse(raw);
  if (!check.success) {
    throw schemaMismatch(
      `spellbook variant fails schema: ${check.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join('.') || '(root)')
        .join(', ')}`,
    );
  }
  const variant: SpellbookVariantInput = check.data;
  const id = variant.id;
  return {
    id,
    comboId: deriveComboId(id),
    status: variant.status,
    uses: (variant.uses ?? []).map((use) => ({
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
    requires: (variant.requires ?? []).map((requirement) => ({
      templateId: requirement.template.id,
      name: requirement.template.name,
      scryfallQuery: requirement.template.scryfallQuery ?? null,
      quantity: requirement.quantity ?? 1,
      zoneLocations: requirement.zoneLocations ?? [],
      mustBeCommander: requirement.mustBeCommander ?? false,
    })),
    produces: (variant.produces ?? []).map((produced) => ({
      featureId: produced.feature.id,
      name: produced.feature.name,
      uncountable: produced.feature.uncountable ?? null,
      status: produced.feature.status ?? null,
      quantity: produced.quantity ?? 1,
    })),
    ofIds: (variant.of ?? []).map((entry) => entry.id),
    includesIds: (variant.includes ?? []).map((entry) => entry.id),
    identity: variant.identity ?? null,
    manaNeeded: variant.manaNeeded ?? null,
    manaValueNeeded: variant.manaValueNeeded ?? null,
    easyPrerequisites: variant.easyPrerequisites ?? null,
    notablePrerequisites: variant.notablePrerequisites ?? null,
    description: variant.description ?? null,
    notes: variant.notes ?? null,
    popularity: variant.popularity ?? null,
    salt: variant.salt === null || variant.salt === undefined ? null : String(variant.salt),
    saltVoteCount: variant.saltVoteCount ?? null,
    spoiler: variant.spoiler ?? false,
    bracketTag: variant.bracketTag ?? null,
    commanderLegal: variant.legalities?.commander ?? null,
  };
}

export function normalizeSpellbookAlias(raw: unknown): NormalizedComboAlias {
  const check = spellbookAliasSchema.safeParse(raw);
  if (!check.success) {
    throw schemaMismatch('spellbook alias fails schema');
  }
  return { id: check.data.id, variantId: check.data.variant ?? null };
}

export interface DownloadResult {
  bytes: number;
  etag: string | null;
  lastModified: string | null;
  /** True when the stored file is gzip data (sniffed magic bytes). */
  gzip: boolean;
}

/**
 * Download the bulk document to a file with the transport guardrails
 * PLAN.md §5.2 requires: hard timeout, redirects followed only within the
 * provider origin (max 3 hops), response-size cap, and mapped error kinds.
 */
export async function downloadSpellbookVariants(
  fetchImpl: typeof fetch,
  config: SpellbookAdapterConfig,
  destPath: string,
): Promise<DownloadResult> {
  let currentUrl = config.baseUrl;
  let hops = 0;
  const origin = new URL(config.baseUrl).origin;
  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: {
          'user-agent': config.userAgent,
          accept: 'application/json',
          'accept-encoding': 'gzip',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (cause) {
      throw transient(`spellbook download failed: ${(cause as Error).message}`, { cause });
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 404) {
      throw providerNotFound(`spellbook bulk document not found at ${currentUrl}`);
    }
    if (response.status === 429) {
      const header = response.headers.get('retry-after');
      const seconds = header === null ? null : Number.parseInt(header, 10);
      throw rateLimited(
        'spellbook rate limited the bulk download',
        Number.isNaN(seconds) ? null : seconds,
      );
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null || hops >= 3) {
        throw policyBlocked(
          `refusing to follow spellbook redirect (status ${response.status}, location ${location ?? 'unknown'})`,
        );
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw policyBlocked(`spellbook redirect location is not a valid URL: ${location}`);
      }
      if (next.origin !== origin) {
        throw policyBlocked(
          `spellbook redirect target origin ${next.origin} differs from the provider origin`,
        );
      }
      currentUrl = next.toString();
      hops += 1;
      continue;
    }
    if (response.status !== 200) {
      throw transient(`spellbook download returned status ${response.status}`);
    }
    if (response.body === null) {
      throw transient('spellbook download returned an empty body');
    }
    // Stream the body to disk in bounded chunks instead of materializing it:
    // undici may transparently decompress the response (the live server sets
    // content-encoding: gzip on the .gz resource), so the received bytes can
    // exceed the declared gzip size many times over (34 MB gz -> 812 MB raw
    // as of 2026-12-20).
    const handle = fs.openSync(destPath, 'w');
    let total = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > SPELLBOOK_MAX_DOWNLOAD_BYTES) {
          throw policyBlocked(
            `spellbook bulk document streamed past the ${SPELLBOOK_MAX_DOWNLOAD_BYTES}-byte safety cap`,
          );
        }
        fs.writeSync(handle, chunk);
      }
    } finally {
      fs.closeSync(handle);
    }
    // Sniff the stored file: 0x1f 0x8b means gzip data (the transport either
    // left the file encoding intact or the endpoint served it uncompressed).
    const magic = Buffer.alloc(2);
    const readFd = fs.openSync(destPath, 'r');
    try {
      fs.readSync(readFd, magic, 0, 2, 0);
    } finally {
      fs.closeSync(readFd);
    }
    const gzip = magic[0] === 0x1f && magic[1] === 0x8b;
    return {
      bytes: total,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
      gzip,
    };
  }
}
