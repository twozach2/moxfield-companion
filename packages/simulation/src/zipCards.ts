import { inflateRawSync } from 'node:zlib';
import { invalidInput } from '@moxfield-companion/domain';

/**
 * Minimal read-only ZIP reader for the engine's card database. The pinned
 * Forge release ships its card definitions as `res/cardsfolder/cardsfolder.zip`
 * and reads the archive directly (Phase 0: "34,495 archived files"), so
 * deck validation must read the same source. Supports STORE (method 0) and
 * DEFLATE (method 8) entries; CRCs are not verified (Forge's archive is
 * trusted content from the pinned release).
 */
export interface ZipEntry {
  name: string;
  content: Buffer;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

function findEndOfCentralDirectory(buffer: Buffer): number {
  const scanStart = Math.max(0, buffer.length - 65_536);
  for (let offset = buffer.length - 22; offset >= scanStart; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw invalidInput('not a zip archive: end-of-central-directory record not found');
}

/** Iterate a zip archive's file entries in central-directory order. */
export function* iterateZipEntries(buffer: Buffer): Generator<ZipEntry> {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < entryCount; index++) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw invalidInput(`zip central directory corrupted at entry ${index}`);
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(data);
    } else if (method === 8) {
      content = inflateRawSync(data);
    } else {
      throw invalidInput(`unsupported zip compression method ${method} for "${name}"`);
    }
    if (!name.endsWith('/')) {
      yield { name, content };
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
}
