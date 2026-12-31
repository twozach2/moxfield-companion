import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import {
  desktopConnectionSchema,
  desktopHealthSchema,
} from '@moxfield-companion/contracts/desktop';
import './style.css';

function useSidecar() {
  const [state, setState] = useState({ status: 'starting' });
  useEffect(() => {
    let timer;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + 15_000;

    async function check() {
      try {
        const connection = desktopConnectionSchema.parse(await invoke('desktop_connection'));
        if (signal.aborted) return;
        if (connection.status === 'starting') {
          if (performance.now() >= deadline) throw new Error('The local backend did not start.');
          timer = setTimeout(check, 200);
          return;
        }
        if (connection.status === 'failed') {
          setState(connection);
          return;
        }
        const response = await fetch(`http://127.0.0.1:${connection.port}/healthz`, {
          headers: { Authorization: `Bearer ${connection.token}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        });
        if (!response.ok) throw new Error(`Local health check failed (HTTP ${response.status}).`);
        const health = desktopHealthSchema.parse(await response.json());
        if (!signal.aborted) setState({ status: 'ready', sqliteVersion: health.sqliteVersion });
      } catch (error) {
        if (!signal.aborted) {
          setState({
            status: 'failed',
            message: error instanceof Error ? error.message : 'Local backend unavailable.',
          });
        }
      }
    }

    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return state;
}

function App() {
  const sidecar = useSidecar();
  return (
    <main>
      <header>
        <p className="eyebrow">Desktop preview</p>
        <h1>Moxfield Companion</h1>
        <p>Local Commander deck analysis.</p>
      </header>
      <section aria-labelledby="backend">
        <h2 id="backend">Local backend</h2>
        <div role="status" aria-live="polite" className={`status ${sidecar.status}`}>
          {sidecar.status === 'starting' && <p>Starting the local backend…</p>}
          {sidecar.status === 'ready' && (
            <p>
              Connected <span>SQLite {sidecar.sqliteVersion}</span>
            </p>
          )}
          {sidecar.status === 'failed' && (
            <p>
              Unavailable <span>{sidecar.message}</span>
            </p>
          )}
        </div>
        <p className="explanation">
          This preview checks the desktop connection with a disposable database. It does not open
          your deck archive.
        </p>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
