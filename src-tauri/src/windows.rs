//! Independent pop-out chat/call windows anchored to the main session core.

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
pub async fn open_popout_window(
    app: AppHandle,
    popout_id: String,
    title: String,
    account_key: String,
    channel_id: String,
    kind: String,
) -> Result<(), String> {
    let safe_id: String = popout_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    if safe_id.is_empty() {
        return Err("Invalid pop-out id".into());
    }
    let label = format!("popout-{safe_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let encoded_ak = url::form_urlencoded::byte_serialize(account_key.as_bytes()).collect::<String>();
    let encoded_ch = url::form_urlencoded::byte_serialize(channel_id.as_bytes()).collect::<String>();
    let encoded_kind = url::form_urlencoded::byte_serialize(kind.as_bytes()).collect::<String>();
    let encoded_title = url::form_urlencoded::byte_serialize(title.as_bytes()).collect::<String>();
    let route = format!(
        "index.html?popout=1&accountKey={encoded_ak}&channelId={encoded_ch}&kind={encoded_kind}&title={encoded_title}"
    );
    WebviewWindowBuilder::new(&app, label, WebviewUrl::App(route.into()))
        .title(title)
        .inner_size(520.0, 560.0)
        .min_inner_size(340.0, 360.0)
        .build()
        .map_err(|e| format!("Failed creating pop-out window: {e}"))?;
    Ok(())
}
