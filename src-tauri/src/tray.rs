//! System tray integration with graceful Linux fallback (`R-TRAY-LINUX`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};

const SCREEN_LOCK_CACHE_TTL: Duration = Duration::from_secs(2);
static SCREEN_LOCK_CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);

pub struct TrayState {
    pub available: AtomicBool,
    pub close_to_tray: AtomicBool,
    pub minimize_to_tray: AtomicBool,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            available: AtomicBool::new(false),
            close_to_tray: AtomicBool::new(true),
            minimize_to_tray: AtomicBool::new(true),
        }
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn init_tray(app: &AppHandle, state: &TrayState) {
    let build = (|| -> Result<(), Box<dyn std::error::Error>> {
        let show = MenuItem::with_id(app, "show", "Show Campfire Pager", true, None::<&str>)?;
        let sep1 = PredefinedMenuItem::separator(app)?;
        let p_online = MenuItem::with_id(app, "presence_online", "Status: Online", true, None::<&str>)?;
        let p_idle = MenuItem::with_id(app, "presence_idle", "Status: Idle", true, None::<&str>)?;
        let p_dnd = MenuItem::with_id(app, "presence_dnd", "Status: Do Not Disturb", true, None::<&str>)?;
        let sep2 = PredefinedMenuItem::separator(app)?;
        let quit = MenuItem::with_id(app, "quit", "Quit Campfire Pager", true, None::<&str>)?;

        let menu = Menu::with_items(app, &[&show, &sep1, &p_online, &p_idle, &p_dnd, &sep2, &quit])?;
        let mut builder = TrayIconBuilder::with_id("campfire-pager-tray")
            .menu(&menu)
            .tooltip("Campfire Pager")
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "show" => show_main_window(app),
                "presence_online" => {
                    let _ = app.emit("tray-presence", "online");
                }
                "presence_idle" => {
                    let _ = app.emit("tray-presence", "idle");
                }
                "presence_dnd" => {
                    let _ = app.emit("tray-presence", "dnd");
                }
                "quit" => {
                    app.exit(0);
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show_main_window(tray.app_handle());
                }
            });

        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        let _tray = builder.build(app)?;
        Ok(())
    })();

    match build {
        Ok(()) => {
            state.available.store(true, Ordering::Relaxed);
        }
        Err(err) => {
            eprintln!("System tray unavailable (falling back to taskbar minimize): {err}");
            state.available.store(false, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
pub fn tray_is_available(state: State<'_, TrayState>) -> bool {
    state.available.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn tray_set_behavior(
    window: tauri::WebviewWindow,
    state: State<'_, TrayState>,
    minimize_to_tray: bool,
    close_to_tray: bool,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.minimize_to_tray.store(minimize_to_tray, Ordering::Relaxed);
    state.close_to_tray.store(close_to_tray, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn tray_set_unread_badge(
    window: tauri::WebviewWindow,
    app: AppHandle,
    count: u32,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if let Some(tray) = app.tray_by_id("campfire-pager-tray") {
        let tip = if count > 0 {
            format!("Campfire Pager ({count} unread)")
        } else {
            "Campfire Pager".to_string()
        };
        let _ = tray.set_tooltip(Some(&tip));
    }
    Ok(())
}

#[tauri::command]
pub fn tray_show_main(window: tauri::WebviewWindow, app: AppHandle) -> Result<(), String> {
    crate::require_main_window(&window)?;
    show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn tray_hide_main(
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_, TrayState>,
) -> Result<bool, String> {
    crate::require_main_window(&window)?;
    if state.available.load(Ordering::Relaxed) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
            return Ok(true);
        }
    }
    Ok(false)
}

fn probe_screen_locked_uncached() -> bool {
    #[cfg(target_os = "linux")]
    {
        if let Ok(session_id) = std::env::var("XDG_SESSION_ID") {
            if !session_id.trim().is_empty() {
                if let Ok(output) = std::process::Command::new("loginctl")
                    .args(["show-session", session_id.trim(), "-p", "LockedHint", "--value"])
                    .output()
                {
                    if output.status.success() {
                        let txt = String::from_utf8_lossy(&output.stdout);
                        return txt.trim().eq_ignore_ascii_case("yes");
                    }
                }
            }
        }
    }
    false
}

#[tauri::command]
pub async fn is_screen_locked() -> bool {
    if let Ok(guard) = SCREEN_LOCK_CACHE.lock() {
        if let Some((at, val)) = *guard {
            if at.elapsed() < SCREEN_LOCK_CACHE_TTL {
                return val;
            }
        }
    }
    let locked = tokio::task::spawn_blocking(probe_screen_locked_uncached)
        .await
        .unwrap_or(false);
    if let Ok(mut guard) = SCREEN_LOCK_CACHE.lock() {
        *guard = Some((Instant::now(), locked));
    }
    locked
}
