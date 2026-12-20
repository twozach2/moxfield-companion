/**
 * Provider abstractions from PLAN.md §5.1 live in ./types.js. Live
 * implementations (Moxfield, Scryfall, Spellbook) are gated behind explicit
 * configuration and approval; nothing performs network I/O unless the caller
 * wires a real transport.
 */
export * from './types.js';
export * from './errors.js';
export * from './imports/text.js';
export * from './imports/csv.js';
export * from './imports/manifest.js';
export * from './imports/exportFile.js';
export * from './imports/detect.js';
export * from './moxfield/adapter.js';
export * from './moxfield/http.js';
export * from './moxfield/schemas.js';
export * from './spellbook/schemas.js';
export * from './spellbook/adapter.js';
export * from './spellbook/stream.js';
export * from './spellbook/external.js';
