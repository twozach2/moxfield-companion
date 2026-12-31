import { createHealthApp } from './health.mjs';
import { openSqliteProof } from './sqlite.mjs';

async function run() {
  const {
    COMPANION_DESKTOP_DATA_DIR: dataDir,
    COMPANION_DESKTOP_ORIGIN: origin,
    COMPANION_DESKTOP_TOKEN: token,
  } = process.env;
  const proof = openSqliteProof(dataDir);
  try {
    const app = createHealthApp({ origin, token, sqliteVersion: proof.sqliteVersion });
    const { promise: stopped, resolve } = Promise.withResolvers();
    let stopping = false;
    function stop() {
      stopping = true;
      resolve();
    }

    // The parent holds stdin open. A shutdown write or EOF ends this process.
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.stdin.once('data', stop);
    process.stdin.once('end', stop);
    process.stdin.once('error', stop);
    process.stdout.once('error', stop);
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      if (!stopping) {
        process.stdout.write(`${JSON.stringify({ port: app.server.address().port })}\n`);
      }
      await stopped;
    } finally {
      process.stdin.destroy();
      await app.close();
    }
  } finally {
    proof.close();
  }
}

try {
  await run();
} catch (error) {
  console.error('Desktop sidecar failed:', error);
  process.exitCode = 1;
}
