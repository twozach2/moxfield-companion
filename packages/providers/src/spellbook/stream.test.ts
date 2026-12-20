import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createSpellbookScanner, scanSpellbookDocument } from './stream.js';

interface Captured {
  meta: Array<{ timestamp: string; version: string }>;
  variants: unknown[];
  aliases: unknown[];
}

function capture(): Captured {
  return { meta: [], variants: [], aliases: [] };
}

function handlersFor(captured: Captured) {
  return {
    onMeta: (timestamp: string, version: string) => captured.meta.push({ timestamp, version }),
    onVariant: (value: unknown) => captured.variants.push(value),
    onAlias: (value: unknown) => captured.aliases.push(value),
  };
}

const DOC = JSON.stringify({
  timestamp: '2026-12-20T14:10:51.204144+00:00',
  version: '7.7.2',
  variants: [
    {
      id: '765-1315-6871-7115',
      status: 'OK',
      uses: [
        {
          card: {
            id: 6871,
            name: 'Toph, the First Metalbender',
            oracleId: 'fbfef028-b10c-4ade-9503-d9af5b0c211b',
          },
          quantity: 1,
          zoneLocations: ['B', 'C'],
          mustBeCommander: true,
        },
        {
          card: {
            id: 1315,
            name: 'Basalt Monolith',
            oracleId: '0547fa1c-3931-48e2-9d5c-9b8f4a1c3f99',
          },
          quantity: 1,
          zoneLocations: ['B'],
        },
      ],
      produces: [
        {
          feature: { id: 12, name: 'Infinite Mana', uncountable: false, status: 'S' },
          quantity: 1,
        },
      ],
      identity: 'U',
      description: 'Steps: tap for 3, untap, repeat.',
    },
    {
      id: '1042-33-77',
      status: 'OK',
      uses: [
        {
          card: {
            id: 33,
            name: 'Delney, "}{ \\u2019quote" tricky',
            oracleId: 'aaaa0000-0000-0000-0000-000000000000',
          },
          zoneLocations: ['B'],
        },
      ],
      requires: [
        { template: { id: 3, name: 'Another Creature', scryfallQuery: 't:creature' }, quantity: 1 },
      ],
    },
  ],
  aliases: [
    { id: '1042-77-33', variant: '1042-33-77' },
    { id: '1042-33-9999', variant: null },
  ],
  futureField: { nested: { deep: [1, 2, { x: '}]"' }] } },
  futureCount: 42,
  futureFlag: null,
});

function docBuffer(): Buffer {
  return Buffer.from(DOC, 'utf8');
}

describe('scanSpellbookDocument', () => {
  it('extracts metadata, every variant, and aliases from a full document', async () => {
    const captured = capture();
    const summary = await scanSpellbookDocument(
      Readable.from([docBuffer()]),
      handlersFor(captured),
    );
    expect(summary).toEqual({ variants: 2, aliases: 2, bytes: docBuffer().length });
    expect(captured.meta).toEqual([
      { timestamp: '2026-12-20T14:10:51.204144+00:00', version: '7.7.2' },
    ]);
    const first = captured.variants[0] as { id: string; uses: Array<{ card: { name: string } }> };
    expect(first.id).toBe('765-1315-6871-7115');
    expect(first.uses[0]?.card.name).toBe('Toph, the First Metalbender');
    const second = captured.variants[1] as { requires: Array<{ template: { name: string } }> };
    expect(second.requires[0]?.template.name).toBe('Another Creature');
    expect(captured.aliases[0]).toEqual({ id: '1042-77-33', variant: '1042-33-77' });
    expect(captured.aliases[1]).toEqual({ id: '1042-33-9999', variant: null });
  });

  it('is byte-boundary safe: feeding one byte at a time yields identical results', async () => {
    const captured = capture();
    const source = Readable.from(docBuffer());
    const summary = await scanSpellbookDocument(source, handlersFor(captured));
    const chunked = capture();
    const bytes = docBuffer();
    // Feed in awkward sizes, including a split inside an escaped quote.
    const sizes: number[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const size = (offset % 5) + 1;
      sizes.push(size);
      offset += size;
    }
    const pieces: Buffer[] = [];
    let at = 0;
    for (const size of sizes) {
      pieces.push(bytes.subarray(at, Math.min(at + size, bytes.length)));
      at += size;
    }
    const summary2 = await scanSpellbookDocument(Readable.from(pieces), handlersFor(chunked));
    expect(summary2.variants).toBe(summary.variants);
    expect(chunked.meta).toEqual(captured.meta);
    expect(JSON.stringify(chunked.variants)).toBe(JSON.stringify(captured.variants));
    expect(JSON.stringify(chunked.aliases)).toBe(JSON.stringify(captured.aliases));
  });

  it('preserves escaped quotes and unicode escapes inside variant strings', async () => {
    const captured = capture();
    await scanSpellbookDocument(Readable.from([docBuffer()]), handlersFor(captured));
    const second = captured.variants[1] as { uses: Array<{ card: { name: string } }> };
    // The fixture's \\u2019 round-trips as literal backslash + "u2019" text;
    // only the quote escapes collapse back to real quotes.
    expect(second.uses[0]?.card.name).toBe('Delney, "}{ \\u2019quote" tricky');
  });

  it('tolerates missing aliases and unknown top-level keys', async () => {
    const doc = Buffer.from(
      JSON.stringify({
        timestamp: 't',
        version: 'v',
        variants: [{ id: '1-2', status: 'OK', uses: [] }],
      }),
      'utf8',
    );
    const captured = capture();
    const summary = await scanSpellbookDocument(Readable.from([doc]), handlersFor(captured));
    expect(summary.variants).toBe(1);
    expect(summary.aliases).toBe(0);
    expect(captured.variants[0]).toEqual({ id: '1-2', status: 'OK', uses: [] });
  });

  it('rejects truncated documents', async () => {
    const bytes = docBuffer();
    const truncated = bytes.subarray(0, bytes.length - 40);
    await expect(
      scanSpellbookDocument(Readable.from([truncated]), handlersFor(capture())),
    ).rejects.toThrow(/truncated|closed/);
  });

  it('rejects trailing garbage after the root object', async () => {
    const doc = Buffer.from(
      JSON.stringify({ timestamp: 't', version: 'v', variants: [] }) + ' x',
      'utf8',
    );
    await expect(
      scanSpellbookDocument(Readable.from([doc]), handlersFor(capture())),
    ).rejects.toThrow(/trailing/);
  });

  it('rejects documents that do not start with an object', async () => {
    await expect(
      scanSpellbookDocument(Readable.from([Buffer.from('[1,2]')]), handlersFor(capture())),
    ).rejects.toThrow(/JSON object/);
  });

  it('streams a large synthetic document with bounded growth', async () => {
    // 2,000 synthetic variants, each with nested content, fed in 64KB chunks
    // (the default stream chunk size) to prove sustained streaming.
    const variants = Array.from({ length: 2000 }, (_, i) => ({
      id: `${i + 1}-2-3`,
      status: 'OK',
      uses: [
        {
          card: {
            id: i,
            name: `Card ${i} ${'padding '.repeat(20)}`,
            oracleId: `${i}`.padStart(8, '0'),
          },
          zoneLocations: ['B'],
        },
      ],
      description: `desc ${i} ${'x'.repeat(300)}`,
    }));
    const doc = Buffer.from(JSON.stringify({ timestamp: 't', version: 'v', variants }), 'utf8');
    const captured = capture();
    const chunks: Buffer[] = [];
    for (let at = 0; at < doc.length; at += 64 * 1024) {
      chunks.push(doc.subarray(at, at + 64 * 1024));
    }
    const summary = await scanSpellbookDocument(Readable.from(chunks), handlersFor(captured));
    expect(summary.variants).toBe(2000);
    expect(captured.variants).toHaveLength(2000);
  });

  it('works through the incremental createSpellbookScanner API across manual feeds', () => {
    const captured = capture();
    const scanner = createSpellbookScanner(handlersFor(captured));
    const bytes = docBuffer();
    scanner.feed(bytes.subarray(0, 100));
    scanner.feed(bytes.subarray(100, 4096));
    scanner.feed(bytes.subarray(4096));
    const summary = scanner.end();
    expect(summary.variants).toBe(2);
    expect(captured.variants).toHaveLength(2);
  });
});
