import fs from 'node:fs';
import path from 'node:path';
import { invalidInput, internalError } from '@moxfield-companion/domain';

export const FORGE_DESKTOP_JAR_PATTERN = /^forge-gui-desktop-(.+)-jar-with-dependencies\.jar$/;

export interface EngineLocation {
  home: string;
  jar: string;
  /** Build/version string from the jar file name, e.g. "2.0.16". */
  jarVersion: string | null;
}

/**
 * Locate the pinned Forge desktop install. Either a home directory
 * containing exactly one desktop jar (preferred; the pinned release layout)
 * or an explicit jar path. Never downloads, never bundles, never probes the
 * network — the engine is a local, user-installed dependency.
 */
export function resolveEngineLocation(options: {
  forgeHome?: string;
  forgeJar?: string;
}): EngineLocation {
  const jarOverride = options.forgeJar?.trim() ?? '';
  const homeOverride = options.forgeHome?.trim() ?? '';
  if (jarOverride !== '') {
    if (!fs.existsSync(jarOverride)) {
      throw invalidInput(`FORGE_JAR does not exist: "${jarOverride}"`);
    }
    const base = path.basename(jarOverride);
    const match = FORGE_DESKTOP_JAR_PATTERN.exec(base);
    return {
      home: path.dirname(jarOverride),
      jar: jarOverride,
      jarVersion: match?.[1] ?? null,
    };
  }
  if (homeOverride === '') {
    throw invalidInput(
      'no engine configured: set FORGE_HOME (the pinned Forge install directory) to use the simulation commands',
    );
  }
  if (!fs.existsSync(homeOverride)) {
    throw invalidInput(`FORGE_HOME does not exist: "${homeOverride}"`);
  }
  const jars = fs
    .readdirSync(homeOverride)
    .map((name) => FORGE_DESKTOP_JAR_PATTERN.exec(name))
    .filter((match): match is RegExpExecArray => match !== null);
  if (jars.length === 0) {
    throw invalidInput(
      `FORGE_HOME "${homeOverride}" contains no forge-gui-desktop-*-jar-with-dependencies.jar`,
    );
  }
  if (jars.length > 1) {
    throw invalidInput(
      `FORGE_HOME "${homeOverride}" contains ${jars.length} desktop jars; pin one via FORGE_JAR`,
    );
  }
  const match = jars[0];
  if (match === undefined) {
    throw internalError('unreachable: matched jar entry was filtered');
  }
  return {
    home: homeOverride,
    jar: path.join(homeOverride, match[0]),
    jarVersion: match[1] ?? null,
  };
}

/** The engine's res/ layout required for validation and offline card data. */
export function assertEngineLayout(location: EngineLocation): void {
  const required = [
    path.join(location.home, 'res', 'cardsfolder'),
    path.join(location.home, 'res', 'editions'),
  ];
  for (const dir of required) {
    if (!fs.existsSync(dir)) {
      throw invalidInput(`engine install is missing "${dir}"; re-install the pinned release`);
    }
  }
}
