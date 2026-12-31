import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const web = path.join(root, 'apps', 'web');
const node = process.env.COMPANION_DESKTOP_NODE;
const cpu = { arm64: 'aarch64', x64: 'x86_64' }[process.arch];
if (process.platform !== 'darwin' || !cpu) throw new Error('Desktop preview requires macOS.');
if (!node || !path.isAbsolute(node)) {
  throw new Error(
    'Set COMPANION_DESKTOP_NODE to an absolute path to the standalone Node 26 binary.',
  );
}
const nodeEnvironment = { PATH: '/usr/bin:/bin' };
const version = execFileSync(node, ['-p', '[process.versions.node, process.arch].join(":")'], {
  encoding: 'utf8',
  env: nodeEnvironment,
}).trim();
if (!version.startsWith('26.') || !version.endsWith(`:${process.arch}`)) {
  throw new Error(`Desktop preview requires Node 26 for ${process.arch}; got ${version}.`);
}
const dylibs = execFileSync('otool', ['-L', node], { encoding: 'utf8' })
  .trim()
  .split('\n')
  .slice(1);
if (dylibs.some((line) => !/^\s*\/(?:usr\/lib|System\/Library)\//.test(line))) {
  throw new Error('Desktop Node must not link to Homebrew or other non-system dylibs.');
}

const scratch = mkdtempSync(path.join(web, '.desktop-prep-'));
try {
  const sidecar = path.join(scratch, 'sidecar');
  execFileSync(
    'pnpm',
    // Tauri copies regular files but skips pnpm's usual symlinked modules.
    [
      '--filter',
      '@moxfield-companion/api',
      'deploy',
      '--prod',
      '--legacy',
      '--offline',
      '--config.node-linker=hoisted',
      sidecar,
    ],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
  execFileSync(
    node,
    [
      '--input-type=module',
      '-e',
      `
    import Database from 'better-sqlite3';
    const db = new Database(':memory:');
    console.log('Bundled Node can load SQLite', db.prepare('select sqlite_version() as v').get().v);
    db.close();
  `,
    ],
    { cwd: sidecar, stdio: 'inherit', env: nodeEnvironment },
  );
  const nodeDir = path.join(web, 'src-tauri', 'binaries');
  mkdirSync(nodeDir, { recursive: true });
  copyFileSync(node, path.join(nodeDir, `companion-node-${cpu}-apple-darwin`));
  const stage = path.join(web, '.desktop-stage');
  rmSync(stage, { recursive: true, force: true });
  renameSync(scratch, stage);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
