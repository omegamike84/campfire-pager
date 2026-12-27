#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod net;
mod pqc;

use net::NetState;

#[tauri::command]
fn get_process_rss_kb() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    if let Some(num) = rest.split_whitespace().next() {
                        if let Ok(kb) = num.parse::<u64>() {
                            return kb;
                        }
                    }
                }
            }
        }
    }
    0
}

#[tauri::command]
fn report_smoke_check(app: tauri::AppHandle, json_report: String) {
    println!("CAMPFIRE_PAGER_SMOKE_REPORT={json_report}");
    if std::env::var("CAMPFIRE_PAGER_SMOKE_CHECK").as_deref() == Ok("1") {
        app.exit(0);
    }
}

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .manage(NetState::default())
        .invoke_handler(tauri::generate_handler![
            get_process_rss_kb,
            report_smoke_check,
            // Pure-Rust PQ Crypto
            pqc::pqc_random_bytes,
            pqc::pqc_sha256,
            pqc::pqc_sha384,
            pqc::pqc_aead_encrypt,
            pqc::pqc_aead_decrypt,
            pqc::pqc_sig_keygen,
            pqc::pqc_sig_public_from_private,
            pqc::pqc_kem_keygen,
            pqc::pqc_kem_public_from_private,
            pqc::pqc_kem_encapsulate,
            pqc::pqc_kem_decapsulate,
            pqc::pqc_hybrid_sign,
            pqc::pqc_hybrid_verify,
            pqc::pqc_derive_password_keys,
            pqc::pqc_derive_recovery_keys,
            pqc::pqc_sign_device_self_sig,
            pqc::pqc_verify_device_self_sig,
            pqc::pqc_wrap_cek_envelope,
            pqc::pqc_unwrap_cek_envelope,
            pqc::pqc_encrypt_message,
            pqc::pqc_decrypt_message,
            pqc::pqc_sign_message,
            pqc::pqc_verify_message_signature,
            pqc::pqc_derive_mek,
            pqc::pqc_encrypt_attachment_blob,
            pqc::pqc_decrypt_attachment_blob,
            pqc::pqc_encrypt_p2p_signal,
            pqc::pqc_decrypt_p2p_signal,
            pqc::pqc_wrap_vault,
            pqc::pqc_unwrap_vault,
            pqc::pqc_encrypt_device_label,
            pqc::pqc_decrypt_device_label,
            pqc::pqc_encode_p2p_chunk,
            pqc::pqc_decode_p2p_chunk,
            // PQ-TLS HTTP & WS Bridge
            net::net_set_server_ca_pem,
            net::net_http_request,
            net::net_ws_connect,
            net::net_ws_send,
            net::net_ws_close,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Campfire Pager");
}
