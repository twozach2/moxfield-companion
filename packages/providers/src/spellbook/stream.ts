import type { Readable } from 'node:stream';
import { schemaMismatch } from '../errors.js';

/**
 * Incremental JSON scanner for the Commander Spellbook bulk document
 * (~775 MB uncompressed; JSON.parse would exceed Node's string limit). The
 * scanner retains at most the current top-level element plus unconsumed
 * chunk bytes, so memory stays bounded while the document streams through.
 * Structure bytes (braces, quotes, escapes) are ASCII, so structure is
 * scanned on Buffers; each `variants[]` / `aliases[]` element is decoded as
 * a complete UTF-8 unit at emit time. String interiors are skipped with
 * native Buffer.indexOf, keeping a full-document scan in the seconds range.
 *
 * The scanner requires the exact keys it serves: `timestamp` and `version`
 * as strings, `variants` and `aliases` as arrays. Unknown top-level keys —
 * scalar or composite — are skipped structurally.
 */

export interface SpellbookScanHandlers {
  onMeta(timestamp: string, version: string): void;
  onVariant(value: unknown): void;
  onAlias(value: unknown): void;
}

export interface SpellbookScanSummary {
  variants: number;
  aliases: number;
  bytes: number;
}

/** A single combo variant is a few KB; 8 MB means the parse is corrupted. */
const MAX_ELEMENT_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 64;

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;

type State =
  'root' | 'key' | 'colon' | 'value' | 'after-value' | 'array' | 'element' | 'skip' | 'done';

export interface SpellbookScanner {
  /** Feed one chunk; throws SchemaMismatch on structural violations. */
  feed(chunk: Buffer): void;
  /** Finish the stream; throws when the document is truncated or keyless. */
  end(): SpellbookScanSummary;
}

export function createSpellbookScanner(handlers: SpellbookScanHandlers): SpellbookScanner {
  let buf = Buffer.alloc(0);
  let pos = 0;
  let state: State = 'root';
  let currentKey = '';

  let timestamp: string | null = null;
  let version: string | null = null;
  let metaEmitted = false;
  let variants = 0;
  let aliases = 0;
  let bytes = 0;

  // Array context: which known array we are inside (or 'unknown').
  let arrayKind: 'variants' | 'aliases' | 'unknown' = 'unknown';
  // Element capture state (state === 'element').
  let elementStart = 0;
  let elementDepth = 0;
  let elementInString = false;
  // Unknown-value skip state (state === 'skip').
  let skipDepth = 0;
  let skipInString = false;
  let skipStartBytes = 0;

  function fail(message: string): never {
    throw schemaMismatch(`spellbook bulk document: ${message}`);
  }

  function skipWs(): boolean {
    while (pos < buf.length && WS.has(buf[pos] ?? -1)) {
      pos += 1;
    }
    return pos < buf.length;
  }

  /**
   * Read a complete JSON string token (opening quote at pos). Returns the
   * decoded value and leaves pos after the closing quote, or null when the
   * token continues past the buffered bytes.
   */
  function readStringToken(): string | null {
    const start = pos;
    let i = start + 1;
    for (;;) {
      if (i >= buf.length) {
        return null;
      }
      const quote = buf.indexOf(QUOTE, i);
      if (quote === -1) {
        return null;
      }
      let run = 0;
      let back = quote - 1;
      while (back > start && buf[back] === BACKSLASH) {
        run += 1;
        back -= 1;
      }
      if (run % 2 === 1) {
        i = quote + 1;
        continue;
      }
      const token = buf.subarray(start, quote + 1).toString('utf8');
      pos = quote + 1;
      try {
        return JSON.parse(token) as string;
      } catch (error) {
        fail(`unparseable string token: ${(error as Error).message}`);
      }
    }
  }

  function emitMetaIfReady(): void {
    if (!metaEmitted && timestamp !== null && version !== null) {
      metaEmitted = true;
      handlers.onMeta(timestamp, version);
    }
  }

  /**
   * Try to make progress: consume one token/step. Returns false when more
   * bytes are needed. Throws SchemaMismatch on structural violations.
   */
  function step(): boolean {
    switch (state) {
      case 'root': {
        if (!skipWs()) {
          return false;
        }
        if (buf[pos] !== OPEN_BRACE) {
          fail('document does not start with a JSON object');
        }
        pos += 1;
        state = 'key';
        return true;
      }
      case 'key': {
        if (!skipWs()) {
          return false;
        }
        if (buf[pos] === CLOSE_BRACE) {
          pos += 1;
          state = 'done';
          return true;
        }
        if (buf[pos] !== QUOTE) {
          fail(`expected an object key, found byte 0x${(buf[pos] ?? 0).toString(16)}`);
        }
        const key = readStringToken();
        if (key === null) {
          return false;
        }
        currentKey = key;
        state = 'colon';
        return true;
      }
      case 'colon': {
        if (!skipWs()) {
          return false;
        }
        if (buf[pos] !== COLON) {
          fail('expected a colon after an object key');
        }
        pos += 1;
        state = 'value';
        return true;
      }
      case 'value': {
        if (!skipWs()) {
          return false;
        }
        const byte = buf[pos];
        if (byte === QUOTE) {
          const value = readStringToken();
          if (value === null) {
            return false;
          }
          if (currentKey === 'timestamp') {
            timestamp = value;
            emitMetaIfReady();
          } else if (currentKey === 'version') {
            version = value;
            emitMetaIfReady();
          }
          state = 'after-value';
          return true;
        }
        if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
          if (currentKey === 'variants' || currentKey === 'aliases') {
            arrayKind = currentKey;
            state = 'array';
          } else {
            arrayKind = 'unknown';
            skipDepth = 1;
            skipInString = false;
            skipStartBytes = bytes;
            state = 'skip';
          }
          pos += 1;
          return true;
        }
        // Scalar value (number, true, false, null): consume to the boundary.
        let i = pos;
        while (
          i < buf.length &&
          buf[i] !== COMMA &&
          buf[i] !== CLOSE_BRACE &&
          !WS.has(buf[i] ?? -1)
        ) {
          i += 1;
        }
        if (i >= buf.length) {
          return false;
        }
        pos = i;
        state = 'after-value';
        return true;
      }
      case 'after-value': {
        if (!skipWs()) {
          return false;
        }
        const byte = buf[pos];
        if (byte === undefined) {
          return false;
        }
        if (byte === COMMA) {
          pos += 1;
          state = 'key';
          return true;
        }
        if (byte === CLOSE_BRACE) {
          // Root close: any remaining bytes in this chunk must be whitespace.
          for (let j = pos + 1; j < buf.length; j += 1) {
            const trailing = buf[j];
            if (trailing !== undefined && !WS.has(trailing)) {
              fail(`trailing byte 0x${trailing.toString(16)} after the root object`);
            }
          }
          pos += 1;
          state = 'done';
          return true;
        }
        fail(`expected ',' or '}' after a value, found byte 0x${byte.toString(16)}`);
      }
      case 'array': {
        if (!skipWs()) {
          return false;
        }
        const byte = buf[pos];
        if (byte === undefined) {
          return false;
        }
        if (byte === CLOSE_BRACKET) {
          pos += 1;
          state = 'after-value';
          return true;
        }
        if (byte === COMMA) {
          pos += 1;
          return true;
        }
        if (byte !== OPEN_BRACE) {
          fail(`expected an object element, found byte 0x${byte.toString(16)}`);
        }
        elementStart = pos;
        elementDepth = 1;
        elementInString = false;
        pos += 1;
        state = 'element';
        return true;
      }
      case 'element': {
        let i = pos;
        while (i < buf.length) {
          const byte = buf[i];
          if (elementInString) {
            const quote = buf.indexOf(QUOTE, i);
            if (quote === -1) {
              break;
            }
            let run = 0;
            let back = quote - 1;
            while (back >= elementStart && buf[back] === BACKSLASH) {
              run += 1;
              back -= 1;
            }
            if (run % 2 === 1) {
              i = quote + 1;
              continue;
            }
            i = quote + 1;
            elementInString = false;
            continue;
          }
          if (byte === QUOTE) {
            elementInString = true;
            i += 1;
            continue;
          }
          if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
            elementDepth += 1;
            if (elementDepth > MAX_DEPTH) {
              fail('element nesting exceeds the depth guard');
            }
            i += 1;
            continue;
          }
          if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
            elementDepth -= 1;
            i += 1;
            if (elementDepth === 0) {
              const text = buf.subarray(elementStart, i).toString('utf8');
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch (error) {
                fail(`unparseable element: ${(error as Error).message}`);
              }
              if (arrayKind === 'aliases') {
                aliases += 1;
                handlers.onAlias(parsed);
              } else {
                variants += 1;
                handlers.onVariant(parsed);
              }
              pos = i;
              state = 'array';
              return true;
            }
            continue;
          }
          i += 1;
        }
        if (i - elementStart > MAX_ELEMENT_BYTES) {
          fail('element exceeds the size guard; the parse is corrupted');
        }
        pos = i;
        return false;
      }
      case 'skip': {
        let i = pos;
        while (i < buf.length) {
          if (bytes - skipStartBytes > MAX_ELEMENT_BYTES) {
            fail('skipped value exceeds the size guard; the parse is corrupted');
          }
          const byte = buf[i];
          if (skipInString) {
            const quote = buf.indexOf(QUOTE, i);
            if (quote === -1) {
              break;
            }
            let run = 0;
            let back = quote - 1;
            while (back >= 0 && buf[back] === BACKSLASH) {
              run += 1;
              back -= 1;
            }
            if (run % 2 === 1) {
              i = quote + 1;
              continue;
            }
            skipInString = false;
            i = quote + 1;
            continue;
          }
          if (byte === QUOTE) {
            skipInString = true;
            i += 1;
            continue;
          }
          if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
            skipDepth += 1;
            if (skipDepth > MAX_DEPTH) {
              fail('skipped value nesting exceeds the depth guard');
            }
            i += 1;
            continue;
          }
          if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
            skipDepth -= 1;
            i += 1;
            if (skipDepth === 0) {
              pos = i;
              state = 'after-value';
              return true;
            }
            continue;
          }
          i += 1;
        }
        pos = i;
        return false;
      }
      case 'done':
        return false;
    }
  }

  function compact(): void {
    // States that keep absolute buffer indices across steps ('element' with
    // elementStart, 'skip' with its scan) must not have bytes dropped under
    // them; their buffers are bounded by the element size guard.
    if (pos === 0 || state === 'element' || state === 'skip') {
      return;
    }
    buf = Buffer.from(buf.subarray(pos));
    pos = 0;
  }

  return {
    feed(chunk: Buffer): void {
      if (chunk.length === 0) {
        return;
      }
      if (state === 'done') {
        fail('input continued after the document ended');
      }
      bytes += chunk.length;
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
      for (;;) {
        const before = pos;
        const progressed = step();
        // step() reassigns `state` inside this closure, so narrowing cannot
        // see the 'done' transition; compare through the explicit type.
        if ((state as State) === 'done') {
          pos = buf.length;
          compact();
          return;
        }
        if (!progressed) {
          break;
        }
        if (pos === before && state !== 'element' && state !== 'skip') {
          // No forward motion without a need-more signal would loop forever.
          fail('scanner made no progress');
        }
      }
      compact();
    },
    end(): SpellbookScanSummary {
      if (state !== 'done') {
        fail('document ended before the root object closed (truncated input)');
      }
      if (!metaEmitted || timestamp === null || version === null) {
        fail('document metadata (timestamp, version) missing');
      }
      return { variants, aliases, bytes };
    },
  };
}

export async function scanSpellbookDocument(
  source: Readable,
  handlers: SpellbookScanHandlers,
): Promise<SpellbookScanSummary> {
  const scanner = createSpellbookScanner(handlers);
  for await (const chunk of source) {
    scanner.feed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return scanner.end();
}
