// Release builds are GUI apps: no console window alongside the webview.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod computer;
mod docks;
mod download;
mod folder;
mod hotkey;
mod job;
mod legacy;
mod links;
mod mention;
mod notify;
mod rpc;
mod sidecar;
mod supervise;
mod tray;
mod update;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use serde::Serialize;
use supervise::Running;
use tauri::{Emitter, Manager, RunEvent, WindowEvent};

/// Passed by the autostart entry so a sign-in launch goes straight to the tray.
const MINIMIZED_FLAG: &str = "--minimized";

/// The desktop smoke tests' build (`tauri.e2e.conf.json`, packages/web/e2e-desktop) has an
/// identifier ending in this, so its single-instance lock, webview storage, logs and window
/// state are all its own and never the installed app's.
const TEST_IDENTIFIER_SUFFIX: &str = ".e2e";
/// The scratch folder a test build keeps its server's database in. Only a test build reads it.
const TEST_DATA_DIR_VAR: &str = "OTHERBENCH_E2E_DATA_DIR";

/// Where the server keeps its data: `None` is the default (`~/.otherbench`), which only the real
/// app uses; it never reads `OTHERBENCH_E2E_DATA_DIR`. A test build starts its server only with
/// that set to an absolute folder, so it can never open the real database either.
fn test_data_dir(identifier: &str, value: Option<std::ffi::OsString>) -> Result<Option<PathBuf>, String> {
    if !identifier.ends_with(TEST_IDENTIFIER_SUFFIX) {
        return Ok(None);
    }
    match value.map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => Ok(Some(dir)),
        _ => Err(format!(
            "This is the desktop smoke tests' build ({identifier}). It starts its server only with {TEST_DATA_DIR_VAR} set to an absolute scratch folder, so it never opens the real ~/.otherbench."
        )),
    }
}

/// What the web app needs to reach its server (web/src/desktop/bridge.ts).
#[derive(Clone, Serialize)]
struct Bootstrap {
    #[serde(rename = "baseUrl")]
    base_url: String,
    token: String,
}

/// Where the server is, or why there is none; empty while it starts or restarts.
/// `bootstrap` waits on it, so the window can appear before the server is ready.
#[derive(Default)]
struct Launch {
    result: Mutex<Option<Result<Bootstrap, String>>>,
    ready: Condvar,
}

impl Launch {
    fn set(&self, result: Option<Result<Bootstrap, String>>) {
        *self.result.lock().unwrap_or_else(|e| e.into_inner()) = result;
        self.ready.notify_all();
    }
}

/// The server died or came back, for every window (web/src/desktop/serverStatus.ts). It never carries the
/// token: a window asks for that itself (`bootstrap`), which the indicator bar may not.
#[derive(Clone, Serialize)]
struct ServerStatus {
    /// `restarting`, `running` (again) or `stopped` (given up on).
    state: &'static str,
}

struct AppState {
    launch: Arc<Launch>,
    server: Arc<Mutex<Option<sidecar::Server>>>,
    /// Set before the server is stopped on purpose, so it isn't started again.
    quitting: Arc<AtomicBool>,
    /// This launch's own arguments (`--open-folder`, `--send`), handed to the
    /// web app once by `launch_args`; a second launch's arrive as `open-args`.
    args: Mutex<Option<Vec<String>>>,
}

/// The arguments OtherBench was started with, the first time it's asked and never
/// again, so a reload of the web app doesn't act on them twice.
#[tauri::command]
fn launch_args(state: tauri::State<'_, AppState>) -> Vec<String> {
    state.args.lock().map(|mut a| a.take().unwrap_or_default()).unwrap_or_default()
}

#[tauri::command]
async fn bootstrap(state: tauri::State<'_, AppState>) -> Result<Bootstrap, String> {
    let launch = state.launch.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = launch.result.lock().map_err(|e| e.to_string())?;
        while guard.is_none() {
            guard = launch.ready.wait(guard).map_err(|e| e.to_string())?;
        }
        guard.clone().expect("checked above")
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The web app's status for the tray (web/src/desktop/useTrayStatus.ts):
/// the tooltip shows how many tool calls are waiting for approval, and the
/// menu each paired machine's status line.
#[tauri::command]
fn set_tray_status(app: tauri::AppHandle, pending_approvals: u32, machines: Option<Vec<String>>) {
    tray::set_status(&app, pending_approvals, &machines.unwrap_or_default());
}

/// Makes `accelerator` the global hotkey for quick chat (Settings → Desktop).
/// The error, if any, is shown in Settings rather than failing silently.
#[tauri::command]
fn set_hotkey(app: tauri::AppHandle, shell: tauri::State<'_, Arc<computer::Shell>>, accelerator: String) -> Result<(), String> {
    hotkey::set(&app, &accelerator, || shell.shortcuts_changed())
}

#[tauri::command]
fn hide_quick(app: tauri::AppHandle) {
    hotkey::hide_quick(&app);
}

/// The indicator bar's Stop (computer.rs). The only command the indicator window may call.
#[tauri::command]
fn computer_stop(app: tauri::AppHandle) {
    computer::stop_from_shell(&app, "button");
}

/// A desktop notification; clicking it opens `chat_id` in `window` (the window
/// that holds its mode: main unless it is an undocked one), or shows
/// `reveal_path` in its folder (notify.rs).
#[tauri::command]
fn show_notification(app: tauri::AppHandle, title: String, body: String, chat_id: Option<String>, reveal_path: Option<String>, window: Option<String>) -> Result<(), String> {
    let window = window.filter(|w| docks::is_target(w) && app.get_webview_window(w).is_some()).unwrap_or_else(|| "main".to_string());
    notify::show(&app, &title, &body, chat_id, reveal_path, window)
}

/// Saves a download from the web app in the user's Downloads folder (download.rs) and returns its full path.
/// The file comes as the raw request body; its name, percent-encoded, in the `x-otherbench-name` header.
#[tauri::command]
async fn save_download(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the file's bytes.".into());
    };
    let name = request.headers().get("x-otherbench-name").and_then(|v| v.to_str().ok()).ok_or("Expected the file's name.")?;
    let name = download::decode_name(name)?;
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    download::save(&dir, &name, bytes).map(|p| p.display().to_string())
}

/// The Files tree's Open in Explorer: opens a folder, never a file (folder.rs).
#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    folder::open(&path)
}

/// A path clicked in a chat: a safe file type opens in its default app, any other file is selected in Explorer, and
/// a path that isn't there yet opens its nearest folder (mention.rs). Says which: "opened", "shown", "folder" or "missing".
#[tauri::command]
fn open_mentioned(app: tauri::AppHandle, path: String, reveal: bool) -> Result<String, String> {
    use tauri_plugin_opener::OpenerExt;
    match mention::action(&path, reveal)? {
        mention::Action::Open(file) => app.opener().open_path(file.to_string_lossy(), None::<&str>).map(|_| "opened".into()).map_err(|e| e.to_string()),
        mention::Action::Reveal(file) => app.opener().reveal_item_in_dir(&file).map(|_| "shown".into()).map_err(|e| e.to_string()),
        mention::Action::Folder(folder) => folder::open(&folder.to_string_lossy()).map(|_| "folder".into()),
        mention::Action::Nearest(folder) => folder::open(&folder.to_string_lossy()).map(|_| "missing".into()),
    }
}

/// Quick chat's Expand: the main window opens the chat and the quick window goes away.
#[tauri::command]
async fn open_chat(app: tauri::AppHandle, chat_id: String) {
    tray::show_main(&app);
    let _ = app.emit_to("main", "open-chat", chat_id);
    hotkey::hide_quick(&app);
}

/// Opens `view` (code or overview) in its own window (docks.rs).
///
/// This and every other command that builds, shows, focuses or closes a window
/// is async on purpose. A synchronous command runs inside WebView2's message
/// handler on the main thread, and a window built there deadlocks (a white
/// frame that can't be closed), while showing or focusing another webview from
/// there makes the windows fight over focus and leaves clicks queued for seconds.
#[tauri::command]
async fn undock(app: tauri::AppHandle, view: String) -> Result<(), String> {
    docks::undock(&app, &view)
}

/// Puts `view` back in the main window, closing its own.
#[tauri::command]
async fn dock(app: tauri::AppHandle, view: String) {
    docks::dock(&app, &view);
}

/// The views in windows of their own now.
#[tauri::command]
async fn undocked() -> Vec<String> {
    docks::current()
}

/// Brings one of the app's windows forward (the mode switch, when a mode is in another window).
#[tauri::command]
async fn show_window(app: tauri::AppHandle, window: String) {
    if docks::is_target(&window) {
        docks::bring_forward(&app, &window);
    }
}

/// Hands `request` (a chat, an app, an issue or a card to open; web/src/desktop/windows.ts
/// reads it) to the window that holds it and brings that window forward. A
/// window that isn't open gets the main window instead.
#[tauri::command]
async fn open_in(app: tauri::AppHandle, window: String, request: serde_json::Value) {
    let target = if docks::is_target(&window) && app.get_webview_window(&window).is_some() { window } else { "main".to_string() };
    docks::bring_forward(&app, &target);
    let _ = app.emit_to(target.as_str(), "open-request", request);
}

/// Which of the app's windows has focus, if any: a notification isn't shown for a chat whose window is being looked at.
#[tauri::command]
async fn focused_window(app: tauri::AppHandle) -> Option<String> {
    ["main", "code", "overview"]
        .into_iter()
        .find(|label| app.get_webview_window(label).and_then(|w| w.is_focused().ok()).unwrap_or(false))
        .map(str::to_string)
}

/// What the updater is doing (update.rs), for Settings → Desktop.
#[tauri::command]
async fn update_status(updates: tauri::State<'_, Arc<update::Updates>>) -> Result<update::UpdateStatus, String> {
    Ok(updates.status())
}

/// `retry`: the user pressed Check now, so a build held back after failing is tried again now as well.
#[tauri::command]
async fn update_check_now(updates: tauri::State<'_, Arc<update::Updates>>, retry: Option<bool>) -> Result<(), String> {
    updates.check_now(retry.unwrap_or(false));
    Ok(())
}

/// "Get beta releases early", kept for this machine only.
#[tauri::command]
async fn update_set_beta(updates: tauri::State<'_, Arc<update::Updates>>, beta: bool) -> Result<(), String> {
    updates.set_beta(beta)
}

/// "Restart and update now", once an update is ready.
#[tauri::command]
async fn update_install_now(updates: tauri::State<'_, Arc<update::Updates>>) -> Result<(), String> {
    updates.install_now();
    Ok(())
}

/// Input in an app window, and whether a composer holds unsent text: the updater installs only once the user is away.
#[tauri::command]
async fn update_activity(window: tauri::WebviewWindow, updates: tauri::State<'_, Arc<update::Updates>>, unsent: bool) -> Result<(), String> {
    updates.activity(window.label(), unsent);
    Ok(())
}

/// The webview origins the bundled UI can be served from. Windows uses
/// `http://tauri.localhost` by default; Linux and macOS use `tauri://localhost`.
/// Debug builds load the Vite dev server instead.
fn cors_origins() -> Vec<String> {
    let mut origins = vec![
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
        "tauri://localhost".to_string(),
    ];
    if cfg!(debug_assertions) {
        origins.push("http://localhost:5173".to_string());
    }
    origins
}

/// The server entry point. `OTHERBENCH_SERVER_SCRIPT` overrides; otherwise a
/// bundled `server/cli.js` resource if present (packaging, Task 40), else
/// the built server in this checkout -- which is what dev runs use.
fn server_script(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(p) = std::env::var("OTHERBENCH_SERVER_SCRIPT") {
        return PathBuf::from(p);
    }
    if let Some(bundled) = bundled_server(app) {
        return bundled;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("packages")
        .join("server")
        .join("dist")
        .join("cli.js")
}

/// The server the installer carries, when this is an installed build. Only an installed build updates itself (update.rs).
fn bundled_server(app: &tauri::AppHandle) -> Option<PathBuf> {
    let bundled = app.path().resource_dir().ok()?.join("server").join("cli.js");
    bundled.exists().then_some(bundled)
}

/// `OTHERBENCH_NODE` overrides; otherwise the Node runtime the installer carries
/// (`node/node.exe` among the resources, Task 40), else `node` from PATH --
/// which is what dev runs use.
fn node_binary(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(p) = std::env::var("OTHERBENCH_NODE") {
        return PathBuf::from(p);
    }
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("node").join(if cfg!(windows) { "node.exe" } else { "node" });
        if bundled.exists() {
            return bundled;
        }
    }
    PathBuf::from("node")
}

/// The title bar, taskbar and tray icon (tray.rs takes the default window icon). Tauri loads it
/// from the exe's icon at the system's large-icon size, which is 80 or more above 200% scaling,
/// but the brand's ICO holds the bold taskbar variant only up to 64 (the master icon above that),
/// so the size is capped there: a shrunk master would blend in with the rest of the family on the taskbar.
#[cfg(windows)]
fn use_small_window_icon<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXICON};
    let size = match unsafe { GetSystemMetrics(SM_CXICON) } {
        n if n > 0 => (n as u32).min(64),
        _ => 32,
    };
    if let Ok(icon) = tauri::image::Image::from_icon_resource(tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID, size, size) {
        context.set_default_window_icon(Some(icon));
    }
}

fn main() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(windows)]
    use_small_window_icon(&mut context);
    let identifier = context.config().identifier.clone();
    // Before the builder: the webview opens its storage folder as the windows are made.
    // Not in a test build, which must leave the installed app's folders alone.
    if !identifier.ends_with(TEST_IDENTIFIER_SUFFIX) {
        legacy::adopt_webview_data();
    }
    let data_dir = test_data_dir(&identifier, std::env::var_os(TEST_DATA_DIR_VAR));
    let launch = Arc::new(Launch::default());
    let server: Arc<Mutex<Option<sidecar::Server>>> = Arc::new(Mutex::new(None));
    let quitting = Arc::new(AtomicBool::new(false));

    let app = tauri::Builder::default()
        // Must be the first plugin. A second launch exits immediately and
        // its arguments arrive here, in the running instance -- which also
        // means a second instance never tries to open the locked database.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            tray::show_main(app);
            let _ = app.emit_to("main", "open-args", argv);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![MINIMIZED_FLAG]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState { launch: launch.clone(), server: server.clone(), quitting: quitting.clone(), args: Mutex::new(Some(std::env::args().collect())) })
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Undocked windows open where they were last, on the same screen (docks.rs).
        // Only theirs: the main window keeps its place as before.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(tauri_plugin_window_state::StateFlags::SIZE | tauri_plugin_window_state::StateFlags::POSITION | tauri_plugin_window_state::StateFlags::MAXIMIZED)
                .with_filter(docks::is_view)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![bootstrap, set_tray_status, launch_args, set_hotkey, hide_quick, open_chat, show_notification, computer_stop, save_download, open_folder, open_mentioned, undock, dock, undocked, show_window, open_in, focused_window, update_status, update_check_now, update_set_beta, update_install_now, update_activity])
        // Closing the main window hides it; the app keeps running in the
        // tray until Quit, so in-flight replies aren't cut off.
        .on_window_event(|window, event| {
            // A closed window's unsent text no longer holds an update back.
            if let WindowEvent::Destroyed = event {
                if let Some(updates) = window.app_handle().try_state::<Arc<update::Updates>>() {
                    updates.window_gone(window.label());
                }
            }
            // The quick-chat window is only ever hidden too: the hotkey brings it back.
            // Closing an undocked window docks its view again (quitting doesn't ask, so they come back).
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" || window.label() == hotkey::QUICK {
                    api.prevent_close();
                    let _ = window.hide();
                } else if docks::is_view(window.label()) {
                    docks::closed(window.app_handle(), window.label());
                }
            }
        })
        .setup(move |app| {
            // Built here, not by Tauri, so they get the link rules (links.rs).
            links::app_windows(app.handle())?;
            tray::build(app.handle())?;
            // The window is created hidden (tauri.conf.json) so a sign-in
            // launch never flashes it on screen; so are the undocked ones.
            // After an update the app comes back as it was: hidden in the tray stays hidden.
            let minimized = std::env::args().any(|a| a == MINIMIZED_FLAG);
            let show = update::take_relaunch_note(app.handle()).unwrap_or(!minimized);
            docks::restore(app.handle(), show);
            if show {
                tray::show_main(app.handle());
            }

            // Started before the server and independent of it: a build whose server won't start can still be replaced.
            let addr_of = server.clone();
            let stop_of = server.clone();
            let quitting_of = quitting.clone();
            let updates = update::Updates::new(
                app.handle(),
                bundled_server(app.handle()).is_some(),
                Box::new(move || addr_of.lock().ok().and_then(|s| s.as_ref().map(|s| (s.port, s.token.clone())))),
                Box::new(move || {
                    quitting_of.store(true, Ordering::SeqCst);
                    let taken = stop_of.lock().ok().and_then(|mut s| s.take());
                    if let Some(s) = taken {
                        s.stop();
                    }
                }),
            );
            updates.start();
            app.manage(updates);

            let log_dir = app.path().app_log_dir()?;
            let spec = data_dir.map(|data_dir| sidecar::LaunchSpec {
                node: node_binary(app.handle()),
                script: server_script(app.handle()),
                cors_origins: cors_origins(),
                log_dir,
                app_version: app.package_info().version.to_string(),
                data_dir,
            });
            // The server's computer-use channel (rpc.rs) is answered here
            // (computer.rs). Off, with no driver at all, unless the switch is set.
            let shell = computer::shell(app.handle());
            app.manage(shell.clone());
            let launch = launch.clone();
            let server = server.clone();
            let handler: Arc<dyn rpc::Handler> = shell;
            let quitting = quitting.clone();
            let app = app.handle().clone();
            std::thread::spawn(move || {
                // The first server's port and token, which every one after it is given (sidecar::start).
                let mut address: Option<(u16, String)> = None;
                supervise::run(
                    &server,
                    &quitting,
                    supervise::POLL,
                    || {
                        let spec = spec.as_ref().map_err(Clone::clone)?;
                        let started = sidecar::start(spec, handler.clone(), address.clone()).or_else(|e| match &address {
                            // Its port may have been taken meanwhile: any other will do, and the windows ask which.
                            Some((port, token)) if *port != 0 => sidecar::start(spec, handler.clone(), Some((0, token.clone()))),
                            _ => Err(e),
                        })?;
                        address = Some((started.port, started.token.clone()));
                        let boot = Bootstrap { base_url: format!("http://127.0.0.1:{}", started.port), token: started.token.clone() };
                        Ok((started, boot))
                    },
                    |status| {
                        let state = match status {
                            supervise::Status::Up { boot, again } => {
                                launch.set(Some(Ok(boot)));
                                again.then_some("running")
                            }
                            supervise::Status::Restarting => {
                                launch.set(None);
                                Some("restarting")
                            }
                            supervise::Status::Down { why, again } => {
                                eprintln!("[otherbench-desktop] the server isn't running: {why}");
                                launch.set(Some(Err(why)));
                                again.then_some("stopped")
                            }
                        };
                        if let Some(state) = state {
                            let _ = app.emit("server-status", ServerStatus { state });
                        }
                    },
                );
            });
            Ok(())
        })
        .build(context)
        .expect("error while building the OtherBench desktop app");

    app.run(move |handle, event| {
        if let RunEvent::Exit = event {
            // Sessions end and the server is told (computer.stopped "quit") before its pipes close.
            computer::shutdown(handle);
            let state = handle.state::<AppState>();
            state.quitting.store(true, Ordering::SeqCst);
            let taken = state.server.lock().ok().and_then(|mut s| s.take());
            if let Some(s) = taken {
                s.stop();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    /// The commands `generate_handler!` registers, read from this file.
    fn registered() -> Vec<String> {
        let src = include_str!("main.rs");
        let start = src.find("generate_handler![").unwrap() + "generate_handler![".len();
        let end = start + src[start..].find(']').unwrap();
        src[start..end].split(',').map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect()
    }

    /// Tauri lets any page it counts as local call an app command unless the
    /// app declares an ACL manifest. With one, a command needs its
    /// `allow-<command>` permission. The app windows (main, quick and the
    /// undocked ones) get every command but `computer_stop`; the indicator bar
    /// gets only that one.
    #[test]
    fn every_app_command_needs_a_permission_only_the_right_windows_have() {
        let build = include_str!("../build.rs");
        let app: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let indicator: serde_json::Value = serde_json::from_str(include_str!("../capabilities/indicator.json")).unwrap();
        let app_granted = app["permissions"].to_string();
        let indicator_granted = indicator["permissions"].to_string();
        let commands = registered();
        assert!(commands.len() >= 16, "{commands:?}");
        for command in commands {
            assert!(build.contains(&format!("\"{command}\"")), "{command} is missing from the app manifest in build.rs");
            let permission = format!("\"allow-{}\"", command.replace('_', "-"));
            if command == "computer_stop" {
                assert!(indicator_granted.contains(&permission), "{permission} is not granted to the indicator");
                assert!(!app_granted.contains(&permission), "{permission} must not be granted to the app windows");
            } else {
                assert!(app_granted.contains(&permission), "{permission} is not granted to the app windows");
                assert!(!indicator_granted.contains(&permission), "{permission} must not be granted to the indicator");
            }
        }
    }

    #[test]
    fn the_app_windows_open_web_links_and_reveal_files_but_never_open_them() {
        let caps: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(caps["windows"], serde_json::json!(["main", "quick", "code", "overview"]));
        for view in crate::docks::VIEWS {
            assert!(caps["windows"].as_array().unwrap().iter().any(|w| w == view), "{view} needs the app permissions");
        }
        assert!(caps.get("remote").is_none());
        let permissions = caps["permissions"].to_string();
        assert!(permissions.contains("opener:allow-open-url"), "web links need the opener: {permissions}");
        assert!(!permissions.contains("open-path"), "Show in folder must never open a file: {permissions}");
    }

    /// WebView2 deadlocks a window built in a synchronous command, and stalls on
    /// one shown or focused from there (tauri's WebviewWindowBuilder docs), so
    /// the commands that touch another window are async.
    #[test]
    fn the_commands_that_touch_windows_are_async() {
        let src = include_str!("main.rs");
        for command in ["undock", "dock", "undocked", "show_window", "open_in", "focused_window", "open_chat"] {
            assert!(src.contains(&format!("async fn {command}(")), "{command} touches a window, so it must be an async command");
        }
    }

    #[test]
    fn only_a_test_build_reads_the_test_data_folder_and_it_needs_one() {
        use super::{test_data_dir, TEST_IDENTIFIER_SUFFIX};
        use std::path::PathBuf;
        let scratch = std::env::temp_dir().join("otherbench-e2e");
        assert_eq!(test_data_dir("dev.otherworld.otherbench", Some(scratch.clone().into())), Ok(None));
        assert_eq!(test_data_dir("dev.otherworld.otherbench", None), Ok(None));
        let test_id = format!("dev.otherworld.otherbench{TEST_IDENTIFIER_SUFFIX}");
        assert_eq!(test_data_dir(&test_id, Some(scratch.clone().into())), Ok(Some(scratch)));
        assert!(test_data_dir(&test_id, None).is_err());
        assert!(test_data_dir(&test_id, Some("".into())).is_err());
        assert!(test_data_dir(&test_id, Some(PathBuf::from("relative").into())).is_err());
    }

    #[test]
    fn the_test_build_config_is_a_separate_app() {
        let real: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let test: serde_json::Value = serde_json::from_str(include_str!("../tauri.e2e.conf.json")).unwrap();
        let id = test["identifier"].as_str().unwrap();
        assert!(id.ends_with(super::TEST_IDENTIFIER_SUFFIX), "{id}");
        assert_ne!(test["identifier"], real["identifier"]);
        assert_ne!(test["mainBinaryName"], "otherbench-desktop", "the test exe must not share the installed app's process name");
    }

    #[test]
    fn the_indicator_window_can_only_stop() {
        let indicator: serde_json::Value = serde_json::from_str(include_str!("../capabilities/indicator.json")).unwrap();
        assert_eq!(indicator["windows"], serde_json::json!(["computer-indicator"]));
        assert_eq!(indicator["permissions"], serde_json::json!(["core:default", "allow-computer-stop"]));
        assert!(indicator.get("remote").is_none());
        assert_eq!(crate::computer::INDICATOR, "computer-indicator");
    }
}
