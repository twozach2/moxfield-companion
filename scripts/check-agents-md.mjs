/**
 * AGENTS.md drift validation (AGENTS.md must stay consistent with code).
 *
 * Checks, without executing anything:
 *   1. every relative file referenced via markdown link or backticked path
 *      in AGENTS.md exists in the repository;
 *   2. every `pnpm <script>` command maps to a script in the root
 *      package.json, or — for `pnpm --filter <pkg> <script>` — to a script
 *      in that workspace package.
 *
 * CI fails when AGENTS.md documents commands or files that no longer exist.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const agentsMdPath = path.resolve('AGENTS.md');
const text = readFileSync(agentsMdPath, 'utf8');

const violations = [];

// 1. Referenced files: markdown links + backticked relative paths.
const linkTargets = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
const backtickPaths = [
  ...text.matchAll(
    /`((?:\.\/|\.\.\/)?(?:docs|packages|apps|scripts|fixtures)\/[A-Za-z0-9._/-]+)`/g,
  ),
].map((m) => m[1]);
for (const target of [...linkTargets, ...backtickPaths]) {
  const clean = target.split('#')[0];
  if (clean === '' || /^[a-z]+:\/\//i.test(clean)) continue;
  if (!existsSync(path.resolve(clean))) {
    violations.push(`referenced file does not exist: ${target}`);
  }
}

// 2. Documented pnpm commands must exist as scripts. Commands are only
// collected from inline backticks and fenced blocks, so prose like
// "uses pnpm when available" is ignored. pnpm builtins are not scripts.
const PNPM_BUILTINS = new Set([
  'install',
  'add',
  'remove',
  'update',
  'exec',
  'run',
  'link',
  'list',
  'outdated',
  'rebuild',
  'pack',
  'publish',
  'store',
  'approve',
  'why',
  'audit',
  'upgrade',
  'dedupe',
  'import',
  'init',
  'dlx',
  'create',
]);

const rootPackage = JSON.parse(readFileSync('package.json', 'utf8'));
const rootScripts = new Set(Object.keys(rootPackage.scripts ?? {}));

const workspaceScripts = new Map();
// Workspace scripts are only needed for --filter commands; map package name
// to its scripts so documented --filter commands can be verified.
const workspaceDirs = [
  'apps/cli',
  ...['analysis', 'contracts', 'domain', 'providers', 'simulation', 'storage', 'sync'].map(
    (name) => `packages/${name}`,
  ),
];
for (const dir of workspaceDirs) {
  const pkgPath = path.join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    workspaceScripts.set(pkg.name, new Set(Object.keys(pkg.scripts ?? {})));
  }
}

const documentedCommands = new Set();
for (const match of text.matchAll(/`pnpm ([a-zA-Z][a-zA-Z0-9:@._/-]*)`/g)) {
  documentedCommands.add(match[1]);
}
for (const fence of text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
  for (const line of fence[1].split(/\r?\n/)) {
    const match = /^\s*pnpm ([a-zA-Z][a-zA-Z0-9:@._/-]*)/.exec(line);
    if (match) documentedCommands.add(match[1]);
  }
}
for (const script of documentedCommands) {
  if (PNPM_BUILTINS.has(script)) continue;
  if (!rootScripts.has(script)) {
    violations.push(`documented command \`pnpm ${script}\` is not a root package.json script`);
  }
}
for (const fence of text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
  for (const line of fence[1].split(/\r?\n/)) {
    const match = /^\s*pnpm --filter ([@a-zA-Z0-9/-]+) ([a-zA-Z0-9:@._/-]+)/.exec(line);
    if (!match) continue;
    const [, pkgName, script] = match;
    const scripts = workspaceScripts.get(pkgName);
    if (!scripts) {
      violations.push(`--filter target workspace not found: ${pkgName}`);
    } else if (!scripts.has(script)) {
      violations.push(`\`pnpm --filter ${pkgName} ${script}\` is not a script of ${pkgName}`);
    }
  }
}

if (violations.length > 0) {
  console.error('AGENTS.md is out of sync with the repository:');
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  process.exit(1);
}
console.log(
  'AGENTS.md validation OK: referenced files exist, documented pnpm commands map to scripts.',
);
