//! 10xeditor desktop shell (Tauri v2).
//!
//! The shell is deliberately thin: it hosts the exact studio frontend the
//! web build ships (`apps/studio/dist`), adds a native menu + open dialog,
//! and supervises the local daemon as a sidecar process on 127.0.0.1:4317.
//! All media/provider work stays in the daemon — the webview gets no
//! filesystem or shell permissions (see capabilities/default.json).

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, RunEvent, State};
use tauri_plugin_dialog::DialogExt;

/// Daemon sidecar handle, killed when the app exits so no orphan listener
/// keeps 127.0.0.1:4317 after the window closes.
struct Daemon(Mutex<Option<Child>>);

/// Spawn the bundled daemon with the system Node runtime.
///
/// Plan (docs/desktop.md): ship a pinned Node binary as a Tauri sidecar
/// (`bundle.externalBin`) and point this at it; until then the desktop app
/// uses `node` from PATH and degrades to the studio's labelled demo mode
/// when Node or the daemon entry is missing — never a hard failure.
fn spawn_daemon(app: &tauri::AppHandle) -> Option<Child> {
    let resource_dir = app.path().resource_dir().ok()?;
    let entry = resource_dir.join("daemon").join("index.ts");
    if !entry.exists() {
        eprintln!("[10xeditor] daemon entry not bundled at {entry:?}; studio demo mode");
        return None;
    }
    match Command::new("node")
        .arg(&entry)
        .env("PORT", "4317")
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => Some(child),
        Err(err) => {
            eprintln!("[10xeditor] could not start daemon ({err}); studio demo mode");
            None
        }
    }
}

fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let open_media = MenuItem::with_id(app, "open-media", "Open Media…", true, Some("CmdOrCtrl+O"))?;
    let export = MenuItem::with_id(app, "export", "Export…", true, Some("CmdOrCtrl+E"))?;
    let palette = MenuItem::with_id(app, "palette", "Command Palette", true, Some("CmdOrCtrl+K"))?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[&open_media, &PredefinedMenuItem::separator(app)?, &export],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &palette,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&file, &edit, &view, &window])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Daemon(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            let menu = build_menu(&handle)?;
            app.set_menu(menu)?;
            let child = spawn_daemon(&handle);
            *app.state::<Daemon>().0.lock().unwrap() = child;
            Ok(())
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open-media" => {
                // Native picker, media extensions only; paths are handed to
                // the studio, which uploads through the daemon asset API.
                let handle = app.clone();
                app.dialog()
                    .file()
                    .add_filter(
                        "Media",
                        &["mp4", "mov", "mkv", "webm", "mp3", "wav", "m4a", "png", "jpg", "jpeg", "webp"],
                    )
                    .pick_files(move |paths| {
                        if let Some(paths) = paths {
                            let list: Vec<String> =
                                paths.iter().map(|p| p.to_string()).collect();
                            let _ = handle.emit("open-media", list);
                        }
                    });
            }
            "export" => {
                let _ = app.emit("menu-export", ());
            }
            "palette" => {
                let _ = app.emit("menu-palette", ());
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building 10xeditor desktop");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(mut child) = app_handle.state::<Daemon>().0.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
