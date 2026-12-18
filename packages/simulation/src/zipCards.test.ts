import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildForgeCardIndex } from './cardsfolder.js';
import { iterateZipEntries } from './zipCards.js';

/** Hand-rolled STORE-method zip (the format the reader must support). */
function buildStoredZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(entry.content.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, entry.content);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(entry.content.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + entry.content.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, eocd]);
}

describe('iterateZipEntries', () => {
  it('reads stored entries by name and content', () => {
    const zip = buildStoredZip([
      { name: 'a/foo.txt', content: Buffer.from('name:Foo Bar\n') },
      { name: 'b/bar.txt', content: Buffer.from('name:Baz\nalt:Alt Name\n') },
    ]);
    const entries = [...iterateZipEntries(zip)];
    expect(entries.map((e) => e.name)).toEqual(['a/foo.txt', 'b/bar.txt']);
    expect(entries[0]?.content.toString()).toContain('Foo Bar');
    expect(entries[1]?.content.toString()).toContain('Alt Name');
  });

  it('rejects non-zip buffers', () => {
    expect(() => [...iterateZipEntries(Buffer.from('definitely not a zip'))]).toThrow(/zip/);
  });
});

describe('buildForgeCardIndex with a zipped database', () => {
  it('indexes card definitions inside cardsfolder.zip', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-zip-home-'));
    const cardsfolder = path.join(home, 'res', 'cardsfolder');
    fs.mkdirSync(cardsfolder, { recursive: true });
    const editions = path.join(home, 'res', 'editions');
    fs.mkdirSync(editions, { recursive: true });
    fs.writeFileSync(path.join(editions, 'Test Set.txt'), 'Code=TST\nScryfallCode=TST\n');
    fs.writeFileSync(
      path.join(cardsfolder, 'cardsfolder.zip'),
      buildStoredZip([
        { name: 'f/foo.txt', content: Buffer.from('name:Foo\nalt:Fo Alt\n') },
        { name: 'b/bar.txt', content: Buffer.from('name:Bar\n') },
      ]),
    );
    const index = buildForgeCardIndex(cardsfolder, editions);
    expect(index.fileCount).toBe(2);
    expect(index.hasCard('foo')).toBe(true);
    expect(index.hasCard('fo alt')).toBe(true);
    expect(index.hasCard('bar')).toBe(true);
    expect(index.hasCard('nope')).toBe(false);
    expect(index.hasEdition('tst')).toBe(true);
    expect(index.hasEdition('nope')).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });
});
