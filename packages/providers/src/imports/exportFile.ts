import fs from 'node:fs';
import { invalidInput } from '@moxfield-companion/domain';
import type { LibraryExportEnvelope } from '@moxfield-companion/contracts';
import { exportEnvelopeSchema } from '@moxfield-companion/contracts';

/** Load and validate a companion library export for re-import. */
export function loadLibraryExport(filePath: string): LibraryExportEnvelope {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw invalidInput(`cannot read export "${filePath}": ${(cause as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (cause) {
    throw invalidInput(`export "${filePath}" is not valid JSON: ${(cause as Error).message}`);
  }
  const parsed = exportEnvelopeSchema.safeParse(json);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw invalidInput(`export "${filePath}" failed validation: ${summary}`);
  }
  return parsed.data;
}
