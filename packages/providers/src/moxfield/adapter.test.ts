import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DiscoveryPage } from '../types.js';
import { MoxfieldProvider } from './adapter.js';
import { fetchTransport, parseRetryAfter, type Transport } from './http.js';
import { ProviderError } from '../errors.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/synthetic/moxfield');

interface ScriptedResponse {
  status: number;
  body: string;
  contentType?: string | null;
  retryAfterSeconds?: number | null;
}

function scriptedTransport(responses: ScriptedResponse[]): Transport & { requests: string[] } {
  const requests: string[] = [];
  let index = 0;
  return {
    requests,
    async request(url) {
      requests.push(url);
      const response = responses[index] ?? {
        status: 500,
        body: 'unexpected extra request',
        contentType: 'application/json',
      };
      index += 1;
      return {
        status: response.status,
        contentType: response.contentType ?? 'application/json',
        retryAfterSeconds: response.retryAfterSeconds ?? null,
        body: response.body,
      };
    },
  };
}

function makeProvider(transport: Transport): MoxfieldProvider {
  return new MoxfieldProvider(
    {
      baseUrl: 'https://api2.moxfield.com',
      userAgent: 'MoxfieldCompanion/0.1 (approved)',
      username: 'synthetic-user',
      timeoutMs: 1000,
    },
    transport,
  );
}

describe('MoxfieldProvider.discover', () => {
  it('parses the verified search envelope into refs with pagination', async () => {
    const transport = scriptedTransport([
      {
        status: 200,
        body: fs.readFileSync(path.join(FIXTURE_DIR, 'discovery-page1.json'), 'utf8'),
      },
    ]);
    const provider = makeProvider(transport);
    const page: DiscoveryPage = await provider.discover({ pageSize: 2 });
    expect(page.decks).toHaveLength(2);
    expect(page.decks[0]).toMatchObject({
      externalId: 'deck-aaaaaaaa-1',
      name: 'Deck Alpha',
      visibility: 'public',
      format: 'commander',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(page.decks[1]?.visibility).toBe('private');
    expect(page.nextCursor).toBe('page:2');
    expect(page.reportedTotal).toBe(3);
    expect(page.coverage).toBe('authorized-account');
    expect(transport.requests[0]).toContain('/v2/decks/search?');
    expect(transport.requests[0]).toContain('authorUserNames=synthetic-user');
    expect(transport.requests[0]).toContain('pageNumber=1');
    expect(transport.requests[0]).toContain('pageSize=2');
    expect(transport.requests[0]).toContain('sortType=updated');
    expect(transport.requests[0]).toContain('sortDirection=descending');
  });

  it('rejects malformed cursors without issuing a request', async () => {
    const transport = scriptedTransport([]);
    const provider = makeProvider(transport);
    await expect(
      provider.discover({ cursor: 'javascript:alert(1)', pageSize: 10 }),
    ).rejects.toThrow(ProviderError);
    await expect(
      provider.discover({ cursor: 'javascript:alert(1)', pageSize: 10 }),
    ).rejects.toMatchObject({
      kind: 'invalid_input',
    });
    expect(transport.requests).toHaveLength(0);
  });

  it('maps provider statuses to discriminated errors (403/429/html)', async () => {
    const provider403 = makeProvider(scriptedTransport([{ status: 403, body: 'nope' }]));
    await expect(provider403.discover({ pageSize: 10 })).rejects.toMatchObject({
      kind: 'forbidden',
    });

    const provider429 = makeProvider(
      scriptedTransport([{ status: 429, body: '', retryAfterSeconds: 42 }]),
    );
    await expect(provider429.discover({ pageSize: 10 })).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 42,
    });

    const providerHtml = makeProvider(
      scriptedTransport([
        { status: 200, body: '<html>challenge</html>', contentType: 'text/html' },
      ]),
    );
    await expect(providerHtml.discover({ pageSize: 10 })).rejects.toMatchObject({
      kind: 'policy_blocked',
    });
  });

  it('raises schema mismatch when required discovery fields are missing', async () => {
    const provider = makeProvider(
      scriptedTransport([{ status: 200, body: JSON.stringify({ data: [{ nameOnly: true }] }) }]),
    );
    await expect(provider.discover({ pageSize: 10 })).rejects.toMatchObject({
      kind: 'schema_mismatch',
    });
  });
});

describe('MoxfieldProvider.fetchDeck', () => {
  it('normalizes the verified boards shape with quantities, printings and finishes', async () => {
    const transport = scriptedTransport([
      { status: 200, body: fs.readFileSync(path.join(FIXTURE_DIR, 'deck-detail.json'), 'utf8') },
    ]);
    const provider = makeProvider(transport);
    const deck = await provider.fetchDeck('deck-aaaaaaaa-1');
    expect(deck.source).toBe('moxfield');
    expect(deck.name).toBe('Synthetic Moxfield Deck');
    expect(deck.visibility).toBe('unlisted');
    expect(deck.declaredBracket).toBe(3);
    expect(deck.sourceBracketEstimate).toBe(3);
    expect(deck.sourceUpdatedAt).toBe('2026-12-10T08:00:00.000Z');
    expect(deck.slots).toHaveLength(5); // 3 mainboard + 1 commander + 1 sideboard; tokens and empty boards contribute none

    const solRing = deck.slots.find((slot) => slot.rawName === 'Sol Ring');
    expect(solRing).toMatchObject({
      board: 'mainboard',
      quantity: 1,
      oracleId: null, // the payload carries no oracle id; the catalog resolves it
      printingId: 'scryfall-solring',
      sourceCardId: 'src-1',
      setCode: 'c21',
      collectorNumber: '310',
      finish: 'nonfoil', // live camelCase 'nonFoil' normalized to the domain enum
      language: 'EN',
    });
    const forest = deck.slots.find((slot) => slot.rawName === 'Forest');
    expect(forest).toMatchObject({
      board: 'mainboard',
      quantity: 5,
      oracleId: null,
      printingId: null, // unresolved stays unresolved
    });
    const ponder = deck.slots.find((slot) => slot.rawName === 'Ponder');
    expect(ponder?.finish).toBe('foil'); // isFoil:true mapped when finish is absent
    expect(ponder?.oracleId).toBeNull(); // unresolved stays unresolved
    const commanders = deck.slots.filter((slot) => slot.board === 'commanders');
    expect(commanders).toHaveLength(1);
    expect(commanders[0]?.rawName).toBe('Atraxa, Grand Unifier');
    expect(deck.slots.find((slot) => slot.board === 'sideboard')).toMatchObject({ quantity: 2 });
    expect(deck.slots.find((slot) => slot.rawName === 'Synthetic Token')).toBeUndefined(); // token board ignored
  });

  it('validates deck ids before building any URL', async () => {
    const transport = scriptedTransport([]);
    const provider = makeProvider(transport);
    await expect(provider.fetchDeck('../etc/passwd')).rejects.toMatchObject({
      kind: 'invalid_input',
    });
    await expect(provider.fetchDeck('has spaces')).rejects.toMatchObject({ kind: 'invalid_input' });
    expect(transport.requests).toHaveLength(0);
  });

  it('accepts the observed public-id alphabet including underscores', async () => {
    // Live discovery returned ids like these (2026-12-17); the earlier
    // pattern rejected them as invalid_input before any request.
    const transport = scriptedTransport([
      { status: 200, body: JSON.stringify({ name: 'X' }) },
      { status: 200, body: JSON.stringify({ name: 'X' }) },
    ]);
    const provider = makeProvider(transport);
    await expect(provider.fetchDeck('sRgiU_vvMkG0IT67T7SaIw')).rejects.toMatchObject({
      kind: 'schema_mismatch',
    });
    expect(transport.requests).toHaveLength(1); // the request was issued
    await expect(provider.fetchDeck('_pZO9VYvVEuKRZNv60o04g')).rejects.toMatchObject({
      kind: 'schema_mismatch',
    });
  });

  it('raises schema mismatch when the boards map is missing', async () => {
    const provider = makeProvider(
      scriptedTransport([{ status: 200, body: JSON.stringify({ name: 'X' }) }]),
    );
    await expect(provider.fetchDeck('deck-aaaaaaaa-1')).rejects.toMatchObject({
      kind: 'schema_mismatch',
    });
  });
});

describe('fetchTransport', () => {
  it('refuses cross-origin redirects (PLAN.md §5.2)', async () => {
    const stubFetch = (async () =>
      new Response('', {
        status: 301,
        headers: { location: 'https://evil.example/deck' },
      })) as typeof fetch;
    const transport = fetchTransport(stubFetch);
    await expect(
      transport.request('https://api2.moxfield.com/v3/decks/all/x', {
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
        allowedOrigin: 'https://api2.moxfield.com',
      }),
    ).rejects.toMatchObject({ kind: 'policy_blocked' });
  });

  it('maps transport failures to transient errors', async () => {
    const stubFetch = (async () => {
      throw new Error('network unreachable');
    }) as typeof fetch;
    const transport = fetchTransport(stubFetch);
    await expect(
      transport.request('https://api2.moxfield.com/x', {
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ kind: 'transient' });
  });
});

describe('parseRetryAfter', () => {
  it('parses seconds and rejects garbage', () => {
    expect(parseRetryAfter('30')).toBe(30);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('computes the wait from an HTTP date and clamps an expired date to zero', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
    try {
      expect(parseRetryAfter('Thu, 01 Jan 2026 00:01:00 GMT')).toBe(60);
      expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:59 GMT')).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});
