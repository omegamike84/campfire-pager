//! Rust PQ-TLS 1.3 HTTP & WebSocket bridge for `@campfire/sdk`.
//!
//! Eliminates WebView CORS restrictions and enables per-server custom CA PEM
//! trust for LAN / Tailscale `tls internal` Campfire deployments.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use url::{Host, Url};

const MAX_DEFAULT_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_KEYS_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ATTACHMENT_RESPONSE_BYTES: usize = 60 * 1024 * 1024;
const MAX_WS_FRAME_BYTES: usize = 256 * 1024;
const FORBIDDEN_WS_QUERY_PARAMS: &[&str] = &["token", "access_token", "jwt", "auth"];

pub struct NetState {
    http_clients: Mutex<HashMap<String, reqwest::Client>>,
    ws_senders: Arc<Mutex<HashMap<String, mpsc::Sender<WsCommand>>>>,
    ca_pems: Mutex<HashMap<String, String>>,
    pub(crate) allowed_origins: Mutex<HashSet<String>>,
}

enum WsCommand {
    SendText(String),
    Close(Option<u16>, Option<String>),
}

impl Default for NetState {
    fn default() -> Self {
        Self {
            http_clients: Mutex::new(HashMap::new()),
            ws_senders: Arc::new(Mutex::new(HashMap::new())),
            ca_pems: Mutex::new(HashMap::new()),
            allowed_origins: Mutex::new(HashSet::new()),
        }
    }
}

#[derive(Deserialize)]
pub struct HttpRequestDto {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body_b64: Option<String>,
    pub max_response_bytes: Option<usize>,
    pub timeout_ms: Option<u64>,
}

#[derive(Serialize)]
pub struct HttpResponseDto {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body_b64: String,
}

#[derive(Clone, Serialize)]
struct WsEventPayload {
    conn_id: String,
    data: Option<String>,
    code: Option<u16>,
    reason: Option<String>,
}

fn origin_key(url_str: &str) -> Result<String, String> {
    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid URL: {e}"))?;
    let scheme = parsed.scheme().to_lowercase();
    if scheme != "https" && scheme != "http" && scheme != "wss" && scheme != "ws" {
        return Err(format!("Unsupported URL scheme: {scheme}"));
    }
    let host = parsed.host_str().ok_or("URL missing host")?;
    let norm_scheme = match scheme.as_str() {
        "wss" => "https",
        "ws" => "http",
        other => other,
    };
    match parsed.port() {
        Some(p) => Ok(format!("{norm_scheme}://{host}:{p}")),
        None => Ok(format!("{norm_scheme}://{host}")),
    }
}

fn validate_ws_url(url_str: &str) -> Result<Url, String> {
    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid WS URL: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "wss" && scheme != "ws" {
        return Err(format!("Unsupported WS scheme: {scheme}"));
    }
    for (k, _) in parsed.query_pairs() {
        let lower = k.to_lowercase();
        if FORBIDDEN_WS_QUERY_PARAMS.contains(&lower.as_str()) {
            return Err(format!(
                "Query-string auth parameter '{k}' is forbidden; use first-frame auth"
            ));
        }
    }
    Ok(parsed)
}

fn build_rustls_client_config(ca_pem: Option<&str>) -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(pem) = ca_pem {
        let mut cursor = std::io::Cursor::new(pem.as_bytes());
        let certs: Vec<_> = rustls_pemfile::certs(&mut cursor)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Invalid custom CA PEM: {e}"))?;
        if certs.is_empty() {
            return Err("Custom CA PEM contained no certificates".into());
        }
        for cert in certs {
            roots
                .add(cert)
                .map_err(|e| format!("Failed adding custom CA cert: {e}"))?;
        }
    }
    // Prefer post-quantum hybrid TLS 1.3 (X25519MLKEM768) via aws-lc-rs and forbid TLS 1.2.
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
    .with_protocol_versions(&[&rustls::version::TLS13])
    .map_err(|e| format!("TLS config error: {e}"))?
    .with_root_certificates(roots)
    .with_no_client_auth())
}

fn is_blocked_metadata_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_link_local() || v4.is_multicast() || v4.is_unspecified()
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return mapped.is_link_local() || mapped.is_multicast() || mapped.is_unspecified();
            }
            let segs = v6.segments();
            // fe80::/10 link-local or fd00:ec2::254 AWS IPv6 metadata
            (segs[0] & 0xffc0) == 0xfe80
                || v6.is_multicast()
                || v6.is_unspecified()
                || v6 == std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254)
        }
    }
}

struct SafeDnsResolver;

impl reqwest::dns::Resolve for SafeDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            let mut safe = Vec::new();
            for addr in addrs {
                if is_blocked_metadata_ip(addr.ip()) {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "Resolved IP is in a blocked link-local/metadata range",
                    )) as Box<dyn std::error::Error + Send + Sync>);
                }
                safe.push(addr);
            }
            if safe.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "No safe IP addresses resolved",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(safe.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn validate_safe_origin(url_str: &str) -> Result<String, String> {
    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.host() {
        Some(Host::Ipv4(v4)) if is_blocked_metadata_ip(IpAddr::V4(v4)) => {
            return Err("Link-local / cloud metadata address is blocked".into());
        }
        Some(Host::Ipv6(v6)) if is_blocked_metadata_ip(IpAddr::V6(v6)) => {
            return Err("Link-local / cloud metadata address is blocked".into());
        }
        Some(Host::Domain(dom)) => {
            if let Ok(ip) = dom.parse::<IpAddr>() {
                if is_blocked_metadata_ip(ip) {
                    return Err("Link-local / cloud metadata address is blocked".into());
                }
            }
        }
        None => return Err("URL missing host".into()),
        _ => {}
    }
    origin_key(url_str)
}

pub(crate) fn origin_key_pub(url_str: &str) -> Result<String, String> {
    origin_key(url_str)
}

pub(crate) fn validate_safe_origin_pub(url_str: &str) -> Result<String, String> {
    validate_safe_origin(url_str)
}

pub(crate) fn build_rustls_client_config_pub(ca_pem: Option<&str>) -> Result<rustls::ClientConfig, String> {
    build_rustls_client_config(ca_pem)
}

impl NetState {
    pub(crate) async fn get_ca_pem(&self, origin: &str) -> Option<String> {
        self.ca_pems.lock().await.get(origin).cloned()
    }

    async fn get_http_client(&self, origin: &str) -> Result<reqwest::Client, String> {
        let mut clients = self.http_clients.lock().await;
        if let Some(c) = clients.get(origin) {
            return Ok(c.clone());
        }
        let ca_pem = self.ca_pems.lock().await.get(origin).cloned();
        let tls_cfg = build_rustls_client_config(ca_pem.as_deref())?;
        let client = reqwest::Client::builder()
            .use_preconfigured_tls(tls_cfg)
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(SafeDnsResolver))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("Failed creating HTTP client: {e}"))?;
        clients.insert(origin.to_string(), client.clone());
        Ok(client)
    }
}

#[tauri::command]
pub async fn net_register_origin(
    window: tauri::WebviewWindow,
    state: State<'_, NetState>,
    server_url: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let key = validate_safe_origin(&server_url)?;
    state.allowed_origins.lock().await.insert(key);
    Ok(())
}

#[tauri::command]
pub async fn net_set_server_ca_pem(
    window: tauri::WebviewWindow,
    state: State<'_, NetState>,
    server_url: String,
    ca_pem: Option<String>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let key = validate_safe_origin(&server_url)?;
    state.allowed_origins.lock().await.insert(key.clone());
    {
        let mut pems = state.ca_pems.lock().await;
        match ca_pem {
            Some(p) if !p.trim().is_empty() => {
                pems.insert(key.clone(), p);
            }
            _ => {
                pems.remove(&key);
            }
        }
    }
    state.http_clients.lock().await.remove(&key);
    Ok(())
}

#[tauri::command]
pub async fn net_http_request(
    window: tauri::WebviewWindow,
    state: State<'_, NetState>,
    req: HttpRequestDto,
) -> Result<HttpResponseDto, String> {
    crate::require_main_window(&window)?;
    let origin = validate_safe_origin(&req.url)?;
    if !state.allowed_origins.lock().await.contains(&origin) {
        return Err(format!(
            "Origin '{origin}' is not registered; add server first"
        ));
    }
    let client = state.get_http_client(&origin).await?;
    let method = reqwest::Method::from_bytes(req.method.to_uppercase().as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;

    let mut builder = client.request(method, &req.url);
    if let Some(ms) = req.timeout_ms {
        builder = builder.timeout(Duration::from_millis(ms.clamp(500, 120_000)));
    }
    for (k, v) in &req.headers {
        builder = builder.header(k.as_str(), v.as_str());
    }
    if let Some(b64) = &req.body_b64 {
        let bytes = B64
            .decode(b64.trim())
            .map_err(|e| format!("Invalid request body base64: {e}"))?;
        builder = builder.body(bytes);
    }

    let max_cap = req
        .max_response_bytes
        .map(|n| n.clamp(1024, MAX_ATTACHMENT_RESPONSE_BYTES))
        .unwrap_or_else(|| {
            if req.url.contains("/keys") {
                MAX_KEYS_RESPONSE_BYTES
            } else if req.url.contains("/attachments/") {
                MAX_ATTACHMENT_RESPONSE_BYTES
            } else {
                MAX_DEFAULT_RESPONSE_BYTES
            }
        });

    let mut resp = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;
    let status = resp.status().as_u16();
    let mut headers_out = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(vs) = v.to_str() {
            headers_out.insert(k.as_str().to_lowercase(), vs.to_string());
        }
    }

    let mut body_bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("HTTP read error: {e}"))?
    {
        if body_bytes.len() + chunk.len() > max_cap {
            return Err(format!("HTTP response exceeded {max_cap} byte cap"));
        }
        body_bytes.extend_from_slice(&chunk);
    }

    Ok(HttpResponseDto {
        status,
        headers: headers_out,
        body_b64: B64.encode(&body_bytes),
    })
}

#[tauri::command]
pub async fn net_ws_connect(
    window: tauri::WebviewWindow,
    app: AppHandle,
    state: State<'_, NetState>,
    conn_id: String,
    url: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let parsed = validate_ws_url(&url)?;
    let origin = validate_safe_origin(&url)?;
    if !state.allowed_origins.lock().await.contains(&origin) {
        return Err(format!(
            "Origin '{origin}' is not registered; add server first"
        ));
    }
    let ca_pem = state.ca_pems.lock().await.get(&origin).cloned();
    let tls_cfg = build_rustls_client_config(ca_pem.as_deref())?;
    let connector = tokio_tungstenite::Connector::Rustls(Arc::new(tls_cfg));

    let (tx, mut rx) = mpsc::channel::<WsCommand>(64);
    let tx_check = tx.clone();
    if let Some(prev) = state.ws_senders.lock().await.insert(conn_id.clone(), tx) {
        let _ = prev.try_send(WsCommand::Close(Some(1000), Some("replaced".into())));
    }

    let ws_senders_ref = Arc::clone(&state.ws_senders);
    let cid = conn_id.clone();
    let target_url = parsed.to_string();

    tokio::spawn(async move {
        let connect_res = tokio_tungstenite::connect_async_tls_with_config(
            target_url,
            None,
            false,
            Some(connector),
        )
        .await;

        let ws_stream = match connect_res {
            Ok((stream, _)) => stream,
            Err(e) => {
                let mut map = ws_senders_ref.lock().await;
                if map.get(&cid).is_some_and(|s| s.same_channel(&tx_check)) {
                    map.remove(&cid);
                }
                drop(map);
                let _ = app.emit(
                    "net-ws-error",
                    WsEventPayload {
                        conn_id: cid.clone(),
                        data: Some(format!("WebSocket connect failed: {e}")),
                        code: None,
                        reason: None,
                    },
                );
                let _ = app.emit(
                    "net-ws-close",
                    WsEventPayload {
                        conn_id: cid,
                        data: None,
                        code: Some(1006),
                        reason: Some("connect_failed".into()),
                    },
                );
                return;
            }
        };

        let _ = app.emit(
            "net-ws-open",
            WsEventPayload {
                conn_id: cid.clone(),
                data: None,
                code: None,
                reason: None,
            },
        );

        let (mut write, mut read) = ws_stream.split();
        let mut close_code = None;
        let mut close_reason = None;

        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    match cmd {
                        Some(WsCommand::SendText(txt)) => {
                            if write.send(WsMessage::Text(txt.into())).await.is_err() {
                                break;
                            }
                        }
                        Some(WsCommand::Close(code, reason)) => {
                            let frame = tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                code: code
                                    .map(tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from)
                                    .unwrap_or(tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal),
                                reason: reason.unwrap_or_default().into(),
                            };
                            let _ = write.send(WsMessage::Close(Some(frame))).await;
                            break;
                        }
                        None => break,
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(WsMessage::Text(txt))) => {
                            if txt.len() > MAX_WS_FRAME_BYTES {
                                close_code = Some(1009);
                                close_reason = Some("Message too big".into());
                                break;
                            }
                            let _ = app.emit(
                                "net-ws-message",
                                WsEventPayload {
                                    conn_id: cid.clone(),
                                    data: Some(txt.to_string()),
                                    code: None,
                                    reason: None,
                                },
                            );
                        }
                        Some(Ok(WsMessage::Close(frame))) => {
                            if let Some(f) = frame {
                                close_code = Some(f.code.into());
                                close_reason = Some(f.reason.to_string());
                            }
                            break;
                        }
                        Some(Ok(WsMessage::Ping(payload))) => {
                            let _ = write.send(WsMessage::Pong(payload)).await;
                        }
                        Some(Ok(_)) => {}
                        Some(Err(e)) => {
                            let _ = app.emit(
                                "net-ws-error",
                                WsEventPayload {
                                    conn_id: cid.clone(),
                                    data: Some(format!("WebSocket error: {e}")),
                                    code: None,
                                    reason: None,
                                },
                            );
                            break;
                        }
                        None => break,
                    }
                }
            }
        }

        let mut map = ws_senders_ref.lock().await;
        if map.get(&cid).is_some_and(|s| s.same_channel(&tx_check)) {
            map.remove(&cid);
        }
        drop(map);

        let _ = app.emit(
            "net-ws-close",
            WsEventPayload {
                conn_id: cid,
                data: None,
                code: close_code,
                reason: close_reason,
            },
        );
    });

    Ok(())
}

#[tauri::command]
pub async fn net_ws_send(
    window: tauri::WebviewWindow,
    state: State<'_, NetState>,
    conn_id: String,
    data: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if data.len() > MAX_WS_FRAME_BYTES {
        return Err("Outbound WS frame exceeds 256 KiB cap".into());
    }
    let sender = state
        .ws_senders
        .lock()
        .await
        .get(&conn_id)
        .cloned()
        .ok_or("WebSocket connection not found")?;
    sender
        .send(WsCommand::SendText(data))
        .await
        .map_err(|_| "WebSocket send channel closed".into())
}

#[tauri::command]
pub async fn net_ws_close(
    window: tauri::WebviewWindow,
    state: State<'_, NetState>,
    conn_id: String,
    code: Option<u16>,
    reason: Option<String>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if let Some(sender) = state.ws_senders.lock().await.remove(&conn_id) {
        let _ = sender.send(WsCommand::Close(code, reason)).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_key_normalizes_schemes() {
        assert_eq!(origin_key("https://cf.example.com/api/v1/info").unwrap(), "https://cf.example.com");
        assert_eq!(origin_key("wss://cf.example.com:8443/api/v1/ws").unwrap(), "https://cf.example.com:8443");
        assert_eq!(origin_key("ws://127.0.0.1:8000/api/v1/ws").unwrap(), "http://127.0.0.1:8000");
        assert_eq!(origin_key("HTTP://LocalHost:8080/foo").unwrap(), "http://localhost:8080");
        assert!(origin_key("ftp://cf.example.com/file").is_err());
    }

    #[test]
    fn validate_safe_origin_blocks_link_local_metadata() {
        assert!(validate_safe_origin("https://cf.example.com").is_ok());
        assert!(validate_safe_origin("http://127.0.0.1:8000").is_ok());
        assert!(validate_safe_origin("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_safe_origin("http://169.254.1.2/foo").is_err());
        assert!(validate_safe_origin("http://[fe80::1]/foo").is_err());
        assert!(validate_safe_origin("http://[::ffff:169.254.169.254]/foo").is_err());
    }

    #[test]
    fn validate_ws_url_rejects_query_auth_tokens() {
        assert!(validate_ws_url("wss://cf.example.com/api/v1/ws").is_ok());
        assert!(validate_ws_url("ws://127.0.0.1:8000/api/v1/ws").is_ok());
        for bad in ["token", "access_token", "jwt", "auth", "TOKEN"] {
            let url = format!("wss://cf.example.com/api/v1/ws?{bad}=secret");
            assert!(validate_ws_url(&url).is_err(), "should reject {bad}");
        }
        assert!(validate_ws_url("https://cf.example.com/api/v1/ws").is_err());
    }
}
