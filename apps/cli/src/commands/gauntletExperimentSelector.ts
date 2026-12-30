import type { Command } from 'commander';
import { invalidInput, notFound } from '@moxfield-companion/domain';
import {
  effectiveCollectionMode,
  getExperiment,
  listExperimentsForDeck,
  type DatabaseHandle,
  type GauntletExperimentRow,
} from '@moxfield-companion/storage';
import { resolveDeckRow, resolveRevisionRef } from '@moxfield-companion/sync';

export interface ExperimentSelectors {
  deck?: string;
  revision?: string;
  pack?: string;
  pilot?: string;
  mode?: string;
}

export function addExperimentScopeOptions(command: Command): Command {
  return command
    .option('--deck <id>', 'focal deck UUID, import:<key>, or local key')
    .option('--pack <id>', 'require this recorded reference pack')
    .option('--mode <mode>', 'require qualified or exploratory collection');
}

export function addExperimentSelectorOptions(command: Command): Command {
  return addExperimentScopeOptions(command)
    .option('--revision <ref>', 'revision UUID, unique prefix, 1-based ordinal, or current')
    .option('--pilot <profile>', 'recorded pilot profile, or stock/custom');
}

export function hasExperimentFilters(opts: ExperimentSelectors): boolean {
  return (
    opts.revision !== undefined ||
    opts.pack !== undefined ||
    opts.pilot !== undefined ||
    opts.mode !== undefined
  );
}

export function resolveExperimentSelection(
  handle: DatabaseHandle,
  experimentId: string | undefined,
  opts: ExperimentSelectors,
): GauntletExperimentRow {
  if (experimentId !== undefined) {
    if (hasExperimentFilters(opts)) {
      throw invalidInput('use an experiment ID or deck filters, not both');
    }
    const experiment = getExperiment(handle.db, experimentId);
    if (experiment === undefined) throw notFound(`experiment not found: ${experimentId}`);
    if (opts.deck !== undefined) {
      const deck = resolveDeckRow(handle, opts.deck);
      if (deck === undefined) throw notFound(`deck not found: ${opts.deck}`);
      if (deck.id !== experiment.focalDeckId) {
        throw invalidInput(`experiment ${experiment.id} does not belong to deck ${opts.deck}`);
      }
    }
    return experiment;
  }
  if (opts.deck === undefined) throw invalidInput('provide an experiment ID or --deck');
  const deck = resolveDeckRow(handle, opts.deck);
  if (deck === undefined) throw notFound(`deck not found: ${opts.deck}`);
  const { mode, pack, pilot, revision } = opts;
  if (mode !== undefined && mode !== 'qualified' && mode !== 'exploratory') {
    throw invalidInput('--mode must be qualified or exploratory');
  }
  let revisionId: string | undefined;
  if (revision === 'current') {
    if (deck.currentRevisionId === null)
      throw notFound(`deck has no current revision: ${opts.deck}`);
    revisionId = deck.currentRevisionId;
  } else if (revision !== undefined) {
    if (revision === '') throw invalidInput('revision selector must not be empty');
    revisionId = resolveRevisionRef(handle, deck.id, revision).id;
  }
  const limit = 20;
  const matches = listExperimentsForDeck(handle.db, deck.id, {
    limit: limit + 1,
    revisionId,
    packId: pack,
    pilot,
    collectionMode: mode,
  });
  if (matches.length === 1) return matches[0]!;
  const description = [
    `deck ${opts.deck}`,
    ...(revision === undefined ? [] : [`revision ${revision}`]),
    ...(pack === undefined ? [] : [`pack ${pack}`]),
    ...(pilot === undefined ? [] : [`pilot ${pilot}`]),
    ...(mode === undefined ? [] : [`mode ${mode}`]),
  ].join(' · ');
  if (matches.length === 0) throw notFound(`no experiments match ${description}`);
  const choices = matches
    .slice(0, limit)
    .map(
      (row) =>
        `  ${row.id} · revision ${row.focalRevisionId ?? 'unknown'} · pack ${row.packId} · ` +
        `pilot ${row.pilotProfile} (MC ${row.pilotMc}) · ${effectiveCollectionMode(row.collectionMode)} · ${row.status}`,
    );
  if (matches.length > limit) choices.push(`  More matches; showing the first ${String(limit)}.`);
  throw invalidInput(
    `multiple experiments match ${description}; narrow the filters or use an experiment ID:\n${choices.join('\n')}`,
  );
}
