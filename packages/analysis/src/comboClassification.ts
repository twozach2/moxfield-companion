import {
  comboFeatureTaxonomy,
  type ComboLabel,
  type ComboVariantClassification,
  type ReadinessCandidateRecord,
} from '@moxfield-companion/contracts';
import { compareStrings } from '@moxfield-companion/domain';

/**
 * Deterministic multilabel feature-ID classifier (VAL-QUAL-013). Pure: no
 * filesystem, database, network or process access. The mapping is keyed on
 * the stable numeric provider `featureId` — never on display prose — so
 * renaming an outcome cannot change its classification and an unknown ID
 * carrying familiar prose stays unclassified. Unknown IDs are retained with
 * their original names, and every output array is sorted deterministically
 * so reordered inputs give identical output.
 *
 * Outcome and resource labels are observations, not capability: they never
 * prove a mechanism, a payoff, legality or review. Loop labels are never
 * derived from an outcome feature; mechanism binding is the binder's job
 * (validated roles in packages/analysis/src/comboBinding.ts).
 */
export function classifyVariantFeatures(
  candidate: Pick<ReadinessCandidateRecord, 'variantId' | 'comboId' | 'features'>,
): ComboVariantClassification {
  const taxonomy = comboFeatureTaxonomy();
  const byFeatureId = new Map<number, string[]>();
  for (const mapping of taxonomy.featureMappings) {
    byFeatureId.set(mapping.featureId, [...mapping.labels]);
  }
  const labelById = new Map<string, ComboLabel>();
  for (const label of taxonomy.labels) {
    labelById.set(label.id, { id: label.id, kind: label.kind });
  }
  const labelsById = (ids: readonly string[]): ComboLabel[] =>
    ids
      .map((id) => labelById.get(id))
      .filter((label): label is ComboLabel => label !== undefined)
      .sort((a, b) => compareStrings(a.id, b.id));

  const features = [...candidate.features].sort(
    (a, b) => a.featureId - b.featureId || compareStrings(a.name, b.name),
  );
  const unclassified: Array<{ featureId: number; name: string }> = [];
  const classifiedFeatures: ComboVariantClassification['features'] = [];
  for (const feature of features) {
    const mapped = byFeatureId.get(feature.featureId);
    if (mapped === undefined) {
      unclassified.push({ featureId: feature.featureId, name: feature.name });
      classifiedFeatures.push({
        featureId: feature.featureId,
        name: feature.name,
        uncountable: feature.uncountable,
        status: feature.status,
        quantity: feature.quantity,
        labels: [],
      });
      continue;
    }
    classifiedFeatures.push({
      featureId: feature.featureId,
      name: feature.name,
      uncountable: feature.uncountable,
      status: feature.status,
      quantity: feature.quantity,
      labels: labelsById(mapped),
    });
  }
  const union = new Map<string, ComboLabel>();
  for (const feature of classifiedFeatures) {
    for (const label of feature.labels) {
      union.set(label.id, label);
    }
  }
  unclassified.sort((a, b) => a.featureId - b.featureId || compareStrings(a.name, b.name));
  return {
    taxonomyVersion: taxonomy.version,
    variantId: candidate.variantId,
    comboId: candidate.comboId,
    labels: [...union.values()].sort((a, b) => compareStrings(a.id, b.id)),
    unclassifiedFeatures: unclassified,
    features: classifiedFeatures,
  };
}
