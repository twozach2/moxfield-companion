import { eq } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';
import { librarySettings } from '../schema.js';

export function getSetting(db: DbExecutor, key: string): string | undefined {
  return db.select().from(librarySettings).where(eq(librarySettings.key, key)).get()?.value;
}

export function setSetting(db: DbExecutor, key: string, value: string): void {
  const updatedAt = new Date().toISOString();
  db.insert(librarySettings)
    .values({ key, value, updatedAt })
    .onConflictDoUpdate({ target: librarySettings.key, set: { value, updatedAt } })
    .run();
}
