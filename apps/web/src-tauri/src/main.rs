use std::{
    sync::{mpsc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{path::BaseDirectory, Manager, RunEvent, State};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};

#[cfg(target_os = "macos")]
const ORIGIN: &str = "tauri://localhost";
#[cfg(not(target_os = "macos"))]
const ORIGIN: &str = "http://tauri.localhost";

#[derive(Clone, Default, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Connection {
    #[default]
    Starting,
    Failed {
        message: String,
    },
    Ready {
        port: u16,
        token: String,
        origin: &'static str,
    },
}

#[derive(Default)]
struct Desktop {
    connection: Connection,
    child: Option<RunningChild>,
    exiting: bool,
}

type DesktopState = Mutex<Desktop>;

struct RunningChild {
    process: CommandChild,
    finished: mpsc::Receiver<()>,
}

#[derive(Deserialize)]
struct Handshake {
    port: std::num::NonZeroU16,
}

#[tauri::command]
fn desktop_connection(state: State<'_, DesktopState>) -> Connection {
    state.lock().unwrap().connection.clone()
}

async fn run_sidecar(app: &tauri::AppHandle) -> Result<(), String> {
    let mut random = [0u8; 32];
    getrandom::fill(&mut random)
        .map_err(|e| format!("Could not generate desktop session token: {e}"))?;
    use std::fmt::Write as _;
    let mut token = String::with_capacity(random.len() * 2);
    for byte in random {
        write!(token, "{byte:02x}").unwrap();
    }

    let entry = app
        .path()
        .resolve("sidecar/src/index.mjs", BaseDirectory::Resource)
        .map_err(|e| format!("Could not resolve desktop sidecar resource: {e}"))?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not resolve desktop app data directory: {e}"))?;
    let command = app
        .shell()
        .sidecar("companion-node")
        .map_err(|e| format!("Could not resolve desktop Node executable: {e}"))?
        .arg(entry)
        .env_clear()
        .env("COMPANION_DESKTOP_DATA_DIR", data_dir)
        .env("COMPANION_DESKTOP_TOKEN", &token)
        .env("COMPANION_DESKTOP_ORIGIN", ORIGIN);

    let state = app.state::<DesktopState>();
    let (done, finished) = mpsc::channel();
    let mut events = {
        let mut desktop = state.lock().unwrap();
        if desktop.exiting {
            return Ok(());
        }
        let (events, child) = command
            .spawn()
            .map_err(|e| format!("Could not start desktop sidecar: {e}"))?;
        desktop.child = Some(RunningChild {
            process: child,
            finished,
        });
        events
    };

    let handshake = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Some(CommandEvent::Stdout(line)) => {
                    return serde_json::from_slice::<Handshake>(&line).map_err(|_| {
                        "Desktop sidecar returned an invalid startup handshake".to_owned()
                    });
                }
                event => check_event(event, &done)?,
            }
        }
    })
    .await
    .map_err(|_| "Desktop sidecar did not start within 10 seconds".to_owned())??;

    {
        let mut desktop = state.lock().unwrap();
        if !desktop.exiting {
            desktop.connection = Connection::Ready {
                port: handshake.port.get(),
                token,
                origin: ORIGIN,
            };
        }
    }

    loop {
        check_event(events.recv().await, &done)?;
    }
}

fn check_event(event: Option<CommandEvent>, done: &mpsc::Sender<()>) -> Result<(), String> {
    match event {
        Some(CommandEvent::Terminated(status)) => {
            let _ = done.send(());
            Err(format!(
                "Desktop sidecar exited (code: {:?}, signal: {:?})",
                status.code, status.signal
            ))
        }
        Some(CommandEvent::Error(_)) => Err("Could not read desktop sidecar status".to_owned()),
        None => Err("Desktop sidecar closed its event stream".to_owned()),
        // Drain output without logging potentially sensitive sidecar diagnostics.
        _ => Ok(()),
    }
}

fn stop_child(child: Option<RunningChild>, graceful: bool) {
    if let Some(mut child) = child {
        if graceful
            && child.process.write(b"shutdown\n").is_ok()
            && child
                .finished
                .recv_timeout(Duration::from_millis(500))
                .is_ok()
        {
            return;
        }
        let _ = child.process.kill();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .manage(DesktopState::default())
        .invoke_handler(tauri::generate_handler![desktop_connection])
        .setup(|app| {
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(message) = run_sidecar(&app).await {
                    let child = {
                        let state = app.state::<DesktopState>();
                        let mut desktop = state.lock().unwrap();
                        if desktop.exiting {
                            return;
                        }
                        desktop.connection = Connection::Failed { message };
                        desktop.child.take()
                    };
                    stop_child(child, false);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not initialize the Moxfield Companion window")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                let child = {
                    let state = app.state::<DesktopState>();
                    let mut desktop = state.lock().unwrap();
                    desktop.exiting = true;
                    desktop.child.take()
                };
                stop_child(child, true);
            }
        });
}
