#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod tray;
mod windows;

pub(crate) use campfire_tauri_core::require_main_window;
use campfire_tauri_core::{
    audio, autostart, fs_stream, hotkeys, install_pq_tls_provider, media, native_audio, net, pqc,
    proxy, store, webview_guard,
};
use autostart::{AutostartConfig, AutostartState};
use fs_stream::{ApprovedFilePathsState, P2pStreamState};
use hotkeys::HotkeyState;
use net::NetState;
use pqc::KeyHandleRegistry;
use proxy::ProxyState;
use std::sync::atomic::Ordering;
use store::{PopoutScopeState, StoreConfig, StoreState};
use tauri::{DragDropEvent, Emitter, Manager, WindowEvent};
use tray::TrayState;

#[tauri::command]
fn get_process_rss_kb(window: tauri::WebviewWindow) -> Result<u64, String> {
    crate::require_main_window(&window)?;
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    if let Some(num) = rest.split_whitespace().next() {
                        if let Ok(kb) = num.parse::<u64>() {
                            return Ok(kb);
                        }
                    }
                }
            }
        }
    }
    Ok(0)
}

#[tauri::command]
fn report_smoke_check(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    json_report: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if std::env::var("CAMPFIRE_PAGER_SMOKE_CHECK").as_deref() == Ok("1") {
        println!("CAMPFIRE_PAGER_SMOKE_REPORT={json_report}");
        app.exit(0);
    }
    Ok(())
}

fn main() {
    // Prefer post-quantum hybrid TLS 1.3 (X25519MLKEM768) via aws-lc-rs.
    install_pq_tls_provider();
    tauri::Builder::default()
        .on_permission_request(|webview, kind| webview_guard::handle_permission_request(&webview, kind))
        .plugin(tauri_plugin_notification::init())
        .manage(NetState::default())
        .manage(ProxyState::default())
        .manage(StoreState::default())
        .manage(KeyHandleRegistry::default())
        .manage(ApprovedFilePathsState::default())
        .manage(P2pStreamState::default())
        .manage(PopoutScopeState::default())
        .manage(AutostartState::new(AutostartConfig::pager()))
        .manage(HotkeyState::default())
        .manage(media::NativeMediaState::default())
        .manage(native_audio::NativeAudioEngineState::default())
        .manage(audio::AudioOutputRouterState::default())
        .manage(TrayState::default())
        .manage(windows::WindowLayoutState::default())
        .setup(|app| {
            if let Some(main_cfg) = app.config().app.windows.first() {
                let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), main_cfg)?;
                webview_guard::apply_webview_guards(builder).build()?;
            }
            let store_state = app.state::<StoreState>();
            if let Err(err) =
                store::init_store_for_app_with_config(app.handle(), &store_state, StoreConfig::pager())
            {
                eprintln!("Campfire Pager store init error: {err}");
            }
            let tray_state = app.state::<TrayState>();
            tray::init_tray(app.handle(), &tray_state);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                if matches!(event, WindowEvent::Destroyed) {
                    let scope = window.app_handle().state::<PopoutScopeState>();
                    scope.unregister(window.label());
                    let _ = window.app_handle().emit_to(
                        "main",
                        "popout-window-closed",
                        window.label().to_string(),
                    );
                }
                return;
            }
            if let WindowEvent::DragDrop(ev) = event {
                match ev {
                    DragDropEvent::Enter { .. } => {
                        let _ = window.app_handle().emit_to("main", "pager-drag-state", true);
                    }
                    DragDropEvent::Leave => {
                        let _ = window.app_handle().emit_to("main", "pager-drag-state", false);
                    }
                    DragDropEvent::Drop { paths, .. } => {
                        let _ = window.app_handle().emit_to("main", "pager-drag-state", false);
                        let approved = window.app_handle().state::<ApprovedFilePathsState>();
                        let mut picked = Vec::new();
                        for path in paths {
                            if let Ok(dto) =
                                approved.register_read_path(path.clone(), Some(256 * 1024 * 1024))
                            {
                                picked.push(dto);
                            }
                        }
                        if !picked.is_empty() {
                            let _ = window
                                .app_handle()
                                .emit_to("main", "pager-files-dropped", picked);
                        }
                    }
                    _ => {}
                }
                return;
            }
            if matches!(event, WindowEvent::Destroyed) {
                window.app_handle().state::<ProxyState>().stop_all();
                window.app_handle().state::<native_audio::NativeAudioEngineState>().stop_all();
                window.app_handle().state::<media::NativeMediaState>().stop_all();
                window.app_handle().state::<audio::AudioOutputRouterState>().stop();
                window.app_handle().state::<P2pStreamState>().clear_all();
                window.app_handle().state::<ApprovedFilePathsState>().clear_all();
                window.app_handle().state::<KeyHandleRegistry>().clear_all();
            } else if let WindowEvent::CloseRequested { api, .. } = event {
                let tray_state = window.app_handle().state::<TrayState>();
                if tray_state.available.load(Ordering::Relaxed)
                    && tray_state.close_to_tray.load(Ordering::Relaxed)
                {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window.app_handle().emit_to("main", "main-window-visibility", false);
                } else {
                    window.app_handle().state::<ProxyState>().stop_all();
                    window
                        .app_handle()
                        .state::<native_audio::NativeAudioEngineState>()
                        .stop_all();
                    window
                        .app_handle()
                        .state::<media::NativeMediaState>()
                        .stop_all();
                    window
                        .app_handle()
                        .state::<audio::AudioOutputRouterState>()
                        .stop();
                }
            } else if matches!(event, WindowEvent::Focused(true)) {
                let _ = window.app_handle().emit_to("main", "main-window-visibility", true);
            } else if matches!(event, WindowEvent::Resized(_) | WindowEvent::Focused(false)) {
                let tray_state = window.app_handle().state::<TrayState>();
                if tray_state.available.load(Ordering::Relaxed)
                    && tray_state.minimize_to_tray.load(Ordering::Relaxed)
                    && window.is_minimized().unwrap_or(false)
                {
                    let _ = window.hide();
                    let _ = window.app_handle().emit_to("main", "main-window-visibility", false);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_process_rss_kb,
            report_smoke_check,
            // Pure-Rust PQ Crypto
            pqc::pqc_random_bytes,
            pqc::pqc_sha256,
            pqc::pqc_sha384,
            pqc::pqc_aead_encrypt,
            pqc::pqc_aead_decrypt,
            pqc::pqc_sig_keygen_handle,
            pqc::pqc_sig_public_from_private,
            pqc::pqc_kem_keygen_handle,
            pqc::pqc_random_cek_handle,
            pqc::pqc_key_handle_release,
            pqc::pqc_key_handle_clear_all,
            pqc::pqc_kem_public_from_private,
            pqc::pqc_kem_encapsulate,
            pqc::pqc_kem_decapsulate,
            pqc::pqc_mlkem_keygen_handle,
            pqc::pqc_mlkem_encapsulate,
            pqc::pqc_mlkem_decapsulate,
            pqc::pqc_x25519_keygen_handle,
            pqc::pqc_x25519_dh,
            pqc::pqc_spqr_dh_ratchet,
            pqc::pqc_spqr_pq_encap_step,
            pqc::pqc_spqr_pq_decap_step,
            pqc::pqc_spqr_chain_step,
            pqc::pqc_pqxdh_derive_sk_handle,
            pqc::pqc_hkdf_sha384,
            pqc::pqc_hybrid_sign,
            pqc::pqc_hybrid_verify,
            pqc::pqc_derive_password_keys,
            pqc::pqc_derive_recovery_keys,
            pqc::pqc_sign_device_self_sig,
            pqc::pqc_verify_device_self_sig,
            pqc::pqc_wrap_cek_envelope,
            pqc::pqc_unwrap_cek_envelope_handle,
            pqc::pqc_encrypt_message,
            pqc::pqc_decrypt_message,
            pqc::pqc_sign_message,
            pqc::pqc_verify_message_signature,
            pqc::pqc_batch_verify_messages,
            pqc::pqc_batch_decrypt_messages,
            pqc::pqc_verify_migration_cert,
            pqc::pqc_derive_mek,
            pqc::pqc_encrypt_attachment_blob,
            pqc::pqc_decrypt_attachment_blob,
            pqc::pqc_encrypt_p2p_signal,
            pqc::pqc_decrypt_p2p_signal,
            pqc::pqc_wrap_vault,
            pqc::pqc_unwrap_vault_sealed,
            pqc::pqc_encrypt_device_label,
            pqc::pqc_decrypt_device_label,
            pqc::pqc_encode_p2p_chunk,
            pqc::pqc_decode_p2p_chunk,
            // Capability-Gated File-Path Streaming & Zero-RAM P2P Transfers
            fs_stream::fs_pick_file_for_upload,
            fs_stream::fs_pick_save_path,
            fs_stream::fs_read_approved_image_bytes,
            fs_stream::fs_hash_approved_file_sha384,
            fs_stream::fs_read_approved_chunk,
            fs_stream::fs_release_approved_token,
            fs_stream::p2p_recv_open,
            fs_stream::p2p_recv_write_chunk,
            fs_stream::p2p_recv_finalize_to_save,
            fs_stream::p2p_recv_abort,
            // PQ-TLS HTTP, Streaming Attachments & WS Bridge
            net::net_register_origin,
            net::net_set_server_ca_pem,
            net::net_http_request,
            net::net_encrypt_and_upload_attachment,
            net::net_encrypt_and_upload_attachment_from_path,
            net::net_download_and_decrypt_attachment,
            net::net_download_and_decrypt_attachment_to_path,
            net::net_ws_connect,
            net::net_ws_send,
            net::net_ws_close,
            // Encrypted Keystore & Local SQLite Cache
            store::store_status,
            store::store_setup_passphrase,
            store::store_unlock_passphrase,
            store::store_switch_to_passphrase,
            store::store_switch_to_os_keyring,
            store::store_lock,
            store::store_upsert_account,
            store::store_upsert_dm_ratchet,
            store::store_delete_dm_ratchet,
            store::store_upsert_channel_cek,
            store::store_upsert_treekem_state,
            store::store_delete_treekem_state,
            store::store_list_accounts_sealed,
            store::store_prune_channels,
            store::store_delete_account,
            store::store_get_pin,
            store::store_set_pin,
            store::store_delete_pin,
            store::store_list_pins,
            store::store_upsert_meta_contact,
            store::store_list_meta_contacts,
            store::store_delete_meta_contact,
            store::store_get_preference,
            store::store_set_preference,
            store::store_upsert_messages,
            store::store_list_messages,
            store::store_delete_cached_message,
            store::store_search_messages,
            // System Tray
            tray::tray_is_available,
            tray::tray_set_behavior,
            tray::tray_set_unread_badge,
            tray::tray_show_main,
            tray::tray_hide_main,
            tray::is_screen_locked,
            // Pop-Out Windows & Main Layout
            windows::open_popout_window,
            windows::set_main_window_layout_mode,
            // LAN LiveKit WSS Loopback Proxy
            proxy::proxy_start_wss,
            proxy::proxy_stop_wss,
            // Native Linux Audio Output Detection & Routing
            audio::media_list_output_devices,
            audio::media_apply_output_device,
            // Native Media Bridge (app audio loopback & capture sources; native LiveKit FFI deferred to Phase 27)
            media::media_native_capabilities,
            media::media_list_audio_apps,
            media::media_start_app_audio_capture,
            media::media_start_app_audio_capture_channel,
            media::media_stop_app_audio_capture,
            media::media_list_capture_sources,
            // Native Rust Audio Engine (LiveKit + SFrame v1, direct PTT gate, DSP/mixer)
            native_audio::media_native_audio_status,
            native_audio::media_native_audio_configure_ptt,
            native_audio::media_native_audio_set_participant_gain,
            native_audio::media_native_audio_list_devices,
            native_audio::media_native_audio_connect,
            native_audio::media_native_audio_disconnect,
            native_audio::media_native_audio_update_sframe_key,
            native_audio::media_native_audio_set_mic,
            native_audio::media_native_audio_set_deafened,
            native_audio::media_native_audio_set_processing,
            native_audio::media_native_audio_set_input_device,
            native_audio::media_native_audio_set_output_device,
            // Cross-Platform Launch at Startup
            autostart::autostart_is_enabled,
            autostart::autostart_set_enabled,
            // Cross-Platform Global Hotkeys (PTT / Mute)
            hotkeys::hotkeys_get_status,
            hotkeys::hotkeys_configure,
            hotkeys::hotkeys_stop,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Campfire Pager");
}
