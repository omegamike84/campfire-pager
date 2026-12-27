//! Ephemeral `127.0.0.1:0` loopback WebSocket proxy for self-signed LAN LiveKit hosts.
//!
//! Only activated when joining a DM call whose parent Campfire server has a custom CA PEM
//! configured. Immediately aborted and dropped when the call exits.

use crate::net::{build_rustls_client_config_pub, origin_key_pub, NetState};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use url::Url;

pub struct ProxyState {
    handles: Mutex<HashMap<String, JoinHandle<()>>>,
}

impl Default for ProxyState {
    fn default() -> Self {
        Self {
            handles: Mutex::new(HashMap::new()),
        }
    }
}

#[derive(Serialize)]
pub struct ProxyStartResult {
    pub proxy_id: String,
    pub local_ws_url: String,
}

fn validate_target_wss(target: &str) -> Result<Url, String> {
    let parsed = Url::parse(target).map_err(|e| format!("Invalid target LiveKit URL: {e}"))?;
    if parsed.scheme() != "wss" && parsed.scheme() != "ws" {
        return Err(format!("Unsupported LiveKit WS scheme: {}", parsed.scheme()));
    }
    if parsed.host_str().is_none() {
        return Err("Target LiveKit URL missing host".into());
    }
    Ok(parsed)
}

#[tauri::command]
pub async fn proxy_start_wss(
    net: State<'_, NetState>,
    proxy_state: State<'_, ProxyState>,
    target_wss_url: String,
    server_url: String,
) -> Result<ProxyStartResult, String> {
    let target = validate_target_wss(&target_wss_url)?;
    let origin = origin_key_pub(&server_url)?;
    let ca_pem = net.get_ca_pem(&origin).await;
    if ca_pem.is_none() {
        return Err("Loopback WSS proxy is only enabled for servers with a custom CA PEM".into());
    }
    let tls_cfg = build_rustls_client_config_pub(ca_pem.as_deref())?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed binding loopback proxy: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed reading proxy port: {e}"))?
        .port();
    let proxy_id = uuid::Uuid::new_v4().to_string();
    let target_str = target.to_string();

    let task = tokio::spawn(async move {
        let connector = tokio_tungstenite::Connector::Rustls(Arc::new(tls_cfg));
        while let Ok((stream, _)) = listener.accept().await {
            let conn = connector.clone();
            let tgt = target_str.clone();
            tokio::spawn(async move {
                let Ok(client_ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let Ok((upstream_ws, _)) = tokio_tungstenite::connect_async_tls_with_config(
                    tgt,
                    None,
                    false,
                    Some(conn),
                )
                .await
                else {
                    return;
                };
                let (mut c_tx, mut c_rx) = client_ws.split();
                let (mut u_tx, mut u_rx) = upstream_ws.split();
                let fwd_up = async {
                    while let Some(Ok(msg)) = c_rx.next().await {
                        if u_tx.send(msg).await.is_err() {
                            break;
                        }
                    }
                };
                let fwd_down = async {
                    while let Some(Ok(msg)) = u_rx.next().await {
                        if c_tx.send(msg).await.is_err() {
                            break;
                        }
                    }
                };
                tokio::select! {
                    _ = fwd_up => {}
                    _ = fwd_down => {}
                }
            });
        }
    });

    proxy_state.handles.lock().await.insert(proxy_id.clone(), task);
    Ok(ProxyStartResult {
        proxy_id,
        local_ws_url: format!("ws://127.0.0.1:{port}"),
    })
}

#[tauri::command]
pub async fn proxy_stop_wss(
    proxy_state: State<'_, ProxyState>,
    proxy_id: String,
) -> Result<(), String> {
    if let Some(handle) = proxy_state.handles.lock().await.remove(&proxy_id) {
        handle.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_target_livekit_ws_url() {
        assert!(validate_target_wss("wss://lk.local:7880/rtc").is_ok());
        assert!(validate_target_wss("ws://127.0.0.1:7880").is_ok());
        assert!(validate_target_wss("https://lk.local").is_err());
        assert!(validate_target_wss("file:///etc/passwd").is_err());
    }
}
