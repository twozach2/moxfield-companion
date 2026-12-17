/** Generate a stable opaque identifier (UUID v4). */
export function newId(): string {
  return globalThis.crypto.randomUUID();
}
