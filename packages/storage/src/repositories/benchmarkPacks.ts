import { eq } from 'drizzle-orm';
import { newId } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import { asExecutor } from '../db.js';
import type { BenchmarkPackRow, BenchmarkScenarioRow } from '../schema.js';
import { benchmarkPacks, benchmarkScenarios } from '../schema.js';

export interface ScenarioSnapshotRef {
  deckId: string;
  revisionId: string;
  functionalHash: string;
}

export interface RegisterScenarioInput {
  slug: string;
  archetype: string;
  opponentDeckIds: string[];
  opponents: ScenarioSnapshotRef[];
}

export interface RegisterPackInput {
  id: string;
  name: string;
  digest: string;
  seatPolicy: string;
  createdAt: string;
  scenarios: RegisterScenarioInput[];
}

/**
 * Register an immutable benchmark pack with its scenarios in one transaction.
 * Packs are versioned content: re-registering an existing pack id or digest
 * returns the existing rows unchanged, never an overwrite.
 */
export function registerBenchmarkPack(db: DbExecutor, input: RegisterPackInput): BenchmarkPackRow {
  const existing = db.select().from(benchmarkPacks).where(eq(benchmarkPacks.id, input.id)).get();
  if (existing) {
    return existing;
  }
  return db.transaction((tx) => {
    const executor = asExecutor(tx);
    const row: BenchmarkPackRow = {
      id: input.id,
      name: input.name,
      digest: input.digest,
      scenarioCount: input.scenarios.length,
      seatPolicy: input.seatPolicy,
      createdAt: input.createdAt,
    };
    executor.insert(benchmarkPacks).values(row).run();
    for (const scenario of input.scenarios) {
      const scenarioRow: BenchmarkScenarioRow = {
        id: `${input.id}:${scenario.slug}`,
        packId: input.id,
        slug: scenario.slug,
        archetype: scenario.archetype,
        opponentDeckIdsJson: JSON.stringify(scenario.opponentDeckIds),
        opponentsJson: JSON.stringify(scenario.opponents),
        createdAt: input.createdAt,
      };
      executor.insert(benchmarkScenarios).values(scenarioRow).run();
    }
    return row;
  });
}

export function getBenchmarkPack(db: DbExecutor, packId: string): BenchmarkPackRow | undefined {
  return db.select().from(benchmarkPacks).where(eq(benchmarkPacks.id, packId)).get();
}

export function listBenchmarkPacks(db: DbExecutor): BenchmarkPackRow[] {
  return db
    .select()
    .from(benchmarkPacks)
    .orderBy(benchmarkPacks.createdAt, benchmarkPacks.id)
    .all();
}

export function listBenchmarkScenarios(db: DbExecutor, packId: string): BenchmarkScenarioRow[] {
  return db
    .select()
    .from(benchmarkScenarios)
    .where(eq(benchmarkScenarios.packId, packId))
    .orderBy(benchmarkScenarios.slug)
    .all();
}

export function countBenchmarkPacks(db: DbExecutor): number {
  return listBenchmarkPacks(db).length;
}
