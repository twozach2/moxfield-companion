import type { NormalizedComboAlias, NormalizedComboVariant } from '@moxfield-companion/contracts';
import { notFound } from '@moxfield-companion/domain';
import { and, eq } from 'drizzle-orm';
import type { DbExecutor } from '../db.js';
import {
  comboAliases,
  comboCards,
  comboDatasets,
  comboRecords,
  type ComboDatasetRow,
} from '../schema.js';

/**
 * Combo dataset import (PLAN.md §11, M7): the Spellbook bulk document is
 * validated while streaming and then promoted atomically inside a single
 * transaction, exactly like the card catalog (PLAN.md §8.1). A failed import
 * leaves the previous active dataset untouched; content tables always hold
 * the active dataset's rows and combo_datasets keeps the history.
 */

export interface ComboDatasetStatus {
  activeDataset: ComboDatasetRow | null;
  historyCount: number;
}

export function comboDatasetStatus(db: DbExecutor): ComboDatasetStatus {
  const history = db.select().from(comboDatasets).all();
  const active = history.find((row) => row.status === 'active') ?? null;
  return { activeDataset: active, historyCount: history.length };
}

export interface ComboImportInput {
  source: string;
  version: string;
  datasetTimestamp: string;
  digest: string;
  sourceUrl: string;
}

export interface ComboImportSummary {
  datasetId: string;
  source: string;
  version: string;
  datasetTimestamp: string;
  digest: string;
  variantCount: number;
  aliasCount: number;
  /** False when this exact digest was already active (no rewrite). */
  promoted: boolean;
  /** Required cards the provider could not pin to an oracle id. */
  unverifiableCardCount: number;
}

export interface ComboImporter {
  addVariant(variant: NormalizedComboVariant): void;
  addAlias(alias: NormalizedComboAlias): void;
  finish(): ComboImportSummary;
}

function insertBatched<T>(rows: T[], size: number, insert: (batch: T[]) => void): void {
  for (let i = 0; i < rows.length; i += size) {
    insert(rows.slice(i, i + size));
  }
}

export function createComboDatasetImporter(db: DbExecutor, input: ComboImportInput): ComboImporter {
  const datasetId = `combos:${input.source}:${input.digest.slice(0, 16)}`;
  const variants: NormalizedComboVariant[] = [];
  const aliases: NormalizedComboAlias[] = [];

  return {
    addVariant(variant) {
      variants.push(variant);
    },
    addAlias(alias) {
      aliases.push(alias);
    },
    finish(): ComboImportSummary {
      const active = db
        .select()
        .from(comboDatasets)
        .where(and(eq(comboDatasets.status, 'active'), eq(comboDatasets.source, input.source)))
        .all();
      const alreadyActive = active.some((row) => row.id === datasetId);
      const unverifiableCardCount = variants.reduce(
        (total, variant) => total + variant.uses.filter((use) => use.oracleId === null).length,
        0,
      );
      if (alreadyActive) {
        return {
          datasetId,
          source: input.source,
          version: input.version,
          datasetTimestamp: input.datasetTimestamp,
          digest: input.digest,
          variantCount: variants.length,
          aliasCount: aliases.length,
          promoted: false,
          unverifiableCardCount,
        };
      }
      db.transaction(() => {
        // The dataset row must exist before content rows reference it;
        // upsert covers re-importing a previously superseded digest.
        db.insert(comboDatasets)
          .values({
            id: datasetId,
            source: input.source,
            version: input.version,
            datasetTimestamp: input.datasetTimestamp,
            digest: input.digest,
            variantCount: variants.length,
            aliasCount: aliases.length,
            status: 'active',
            sourceUrl: input.sourceUrl,
            importedAt: new Date().toISOString(),
          })
          .onConflictDoUpdate({
            target: comboDatasets.id,
            set: {
              status: 'active',
              variantCount: variants.length,
              aliasCount: aliases.length,
              importedAt: new Date().toISOString(),
            },
          })
          .run();
        for (const row of active) {
          if (row.id === datasetId) {
            continue;
          }
          db.update(comboDatasets)
            .set({ status: 'superseded' })
            .where(eq(comboDatasets.id, row.id))
            .run();
        }
        db.delete(comboAliases).run();
        db.delete(comboCards).run();
        db.delete(comboRecords).run();
        insertBatched(variants, 500, (batch) =>
          db
            .insert(comboRecords)
            .values(
              batch.map((variant) => ({
                id: variant.id,
                datasetId,
                comboId: variant.comboId,
                status: variant.status,
                identity: variant.identity,
                manaNeeded: variant.manaNeeded,
                manaValueNeeded: variant.manaValueNeeded,
                easyPrerequisites: variant.easyPrerequisites,
                notablePrerequisites: variant.notablePrerequisites,
                description: variant.description,
                notes: variant.notes,
                popularity: variant.popularity,
                salt: variant.salt,
                saltVoteCount: variant.saltVoteCount,
                spoiler: variant.spoiler,
                bracketTag: variant.bracketTag,
                commanderLegal: variant.commanderLegal,
                sourceUrl: `https://commanderspellbook.com/combo/${variant.comboId}/`,
                producesJson: JSON.stringify(variant.produces),
                requiresJson: JSON.stringify(variant.requires),
                ofJson: JSON.stringify(variant.ofIds),
                includesJson: JSON.stringify(variant.includesIds),
              })),
            )
            .run(),
        );
        const cardRows = variants.flatMap((variant) =>
          variant.uses.map((use, index) => ({
            id: `${variant.id}#${index}`,
            variantId: variant.id,
            oracleId: use.oracleId,
            cardName: use.cardName,
            quantity: use.quantity,
            zoneLocationsJson: JSON.stringify(use.zoneLocations),
            mustBeCommander: use.mustBeCommander,
            usedFace: use.usedFace,
            cardStatesJson: JSON.stringify({
              battlefield: use.battlefieldCardState,
              exile: use.exileCardState,
              library: use.libraryCardState,
              graveyard: use.graveyardCardState,
            }),
            cardIndex: index,
          })),
        );
        insertBatched(cardRows, 1000, (batch) => db.insert(comboCards).values(batch).run());
        const aliasRows = aliases.map((alias) => ({
          id: alias.id,
          variantId: alias.variantId,
        }));
        // Alias rows may reference variants outside this dataset's window
        // (provider-side orphans); keep only resolvable ones inside the FK.
        const knownVariants = new Set(variants.map((variant) => variant.id));
        insertBatched(
          aliasRows.filter((row) => row.variantId !== null && knownVariants.has(row.variantId)),
          1000,
          (batch) => db.insert(comboAliases).values(batch).run(),
        );
      });
      return {
        datasetId,
        source: input.source,
        version: input.version,
        datasetTimestamp: input.datasetTimestamp,
        digest: input.digest,
        variantCount: variants.length,
        aliasCount: aliases.length,
        promoted: true,
        unverifiableCardCount,
      };
    },
  };
}

/** The active combo dataset row, or a named error when none was imported. */
export function requireActiveComboDataset(db: DbExecutor): ComboDatasetRow {
  const { activeDataset } = comboDatasetStatus(db);
  if (activeDataset === null) {
    throw notFound('no active combo dataset; run `companion combos sync` first');
  }
  return activeDataset;
}
