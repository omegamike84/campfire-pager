//! Independent pop-out chat/call windows anchored to the main session core.

use campfire_tauri_core::popout::{
    normalize_popout_kind, popout_dimensions_for_kind, sanitize_popout_id, sanitize_popout_title,
    validate_popout_scope,
};
use campfire_tauri_core::store::{PopoutScopeEntry, PopoutScopeState};
use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[derive(Default)]
pub struct WindowLayoutState {
    pub last_full_size: Mutex<Option<(f64, f64)>>,
}

#[tauri::command]
pub fn set_main_window_layout_mode(
    window: tauri::WebviewWindow,
    state: State<'_, WindowLayoutState>,
    compact: bool,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let current = window
        .inner_size()
        .map(|s| (s.width as f64 / scale, s.height as f64 / scale))
        .unwrap_or((980.0, 680.0));

    if compact {
        if current.0 > 520.0 {
            if let Ok(mut saved) = state.last_full_size.lock() {
                *saved = Some(current);
            }
        }
        let target_h = current.1.clamp(560.0, 900.0);
        let _ = window.set_min_size(Some(LogicalSize::new(360.0, 480.0)));
        let _ = window.set_size(LogicalSize::new(440.0, target_h));
    } else {
        let saved = state.last_full_size.lock().ok().and_then(|g| *g);
        let _ = window.set_min_size(Some(LogicalSize::new(680.0, 480.0)));
        let (target_w, target_h) = match saved {
            Some((w, h)) => (w.max(760.0), h.max(520.0)),
            None if current.0 < 680.0 => (980.0, current.1.max(680.0)),
            None => (current.0.max(760.0), current.1.max(520.0)),
        };
        if current.0 < 680.0 || saved.is_some() {
            let _ = window.set_size(LogicalSize::new(target_w, target_h));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_popout_window(
    window: tauri::WebviewWindow,
    app: AppHandle,
    scope: State<'_, PopoutScopeState>,
    popout_id: String,
    title: String,
    account_key: String,
    channel_id: String,
    kind: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let safe_id = sanitize_popout_id(&popout_id);
    if safe_id.is_empty() {
        return Err("Invalid pop-out id".into());
    }
    validate_popout_scope(&account_key, &channel_id)?;
    let norm_kind = normalize_popout_kind(&kind);
    let safe_title = sanitize_popout_title(&title);
    let entry = PopoutScopeEntry {
        account_key: account_key.clone(),
        channel_id: channel_id.clone(),
        kind: norm_kind.to_string(),
        streamer_identity: None,
    };
    let label = format!("popout-{safe_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        scope.register_entry(label, entry);
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let encoded_ak = url::form_urlencoded::byte_serialize(account_key.as_bytes()).collect::<String>();
    let encoded_ch = url::form_urlencoded::byte_serialize(channel_id.as_bytes()).collect::<String>();
    let encoded_kind = url::form_urlencoded::byte_serialize(norm_kind.as_bytes()).collect::<String>();
    let encoded_title = url::form_urlencoded::byte_serialize(safe_title.as_bytes()).collect::<String>();
    let route = format!(
        "index.html?popout=1&accountKey={encoded_ak}&channelId={encoded_ch}&kind={encoded_kind}&title={encoded_title}"
    );
    scope.register_entry(label.clone(), entry);
    let (init_w, init_h, min_w, min_h) = popout_dimensions_for_kind(norm_kind);
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(route.into()))
        .title(&safe_title)
        .inner_size(init_w, init_h)
        .min_inner_size(min_w, min_h);
    if let Err(e) = campfire_tauri_core::webview_guard::apply_webview_guards(builder).build() {
        scope.unregister(&label);
        return Err(format!("Failed creating pop-out window: {e}"));
    }
    Ok(())
}
