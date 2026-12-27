# Campfire Pager — System & Product Blueprint

> **Status:** Pre-Implementation Blueprint v1.0 (2026-12-27)  
> **Protocol Target:** `PROTOCOL.md` v0.12 (`mlkem768-mldsa65-aes256gcm-v1`)  
> **License:** Apache-2.0  
> **Target Platforms:** Windows (WebView2) · macOS (WKWebView) · Linux — Debian/Ubuntu, Arch, and Red Hat/Fedora (WebKitGTK 4.1)

---

## 1. Product Vision, Objectives & Scope

**Campfire Pager** is a standalone, minimal-footprint, AIM/ICQ/Pidgin-inspired multi-account desktop messaging app for [Campfire](../campfire-server). It aggregates multiple self-hosted Campfire servers and accounts into a single consolidated Buddy List, Group DM hub, and text-channel client—bringing back the instant, lightweight feel of classic desktop pagers with a modern two-tone aesthetic and NIST Post-Quantum End-to-End Encryption.

### Objectives
1. **Primary Objective — Lightweight Multi-Account Pager:** Connect to multiple Campfire servers and accounts concurrently, view consolidated online/offline friends (with server avatars and optional local meta-contacts), chat in 1:1 DMs, Group DMs, and text channels with emojis and minimal formatting (`B` / `I` / `U`), place E2EE audio and video calls, and send files via encrypted server attachments or direct P2P.
2. **Secondary Objective — `campfire-sdk` & Docs Validation Testbed:** Consume [`@campfire/sdk`](../campfire-sdk/ts) and [`SDK_USER_GUIDE.md`](../campfire-sdk/docs/SDK_USER_GUIDE.md) directly as a real-world human client. Every missing API, runtime constraint, ergonomics friction point, or documentation gap is logged in [`SDK_GAPS.md`](./SDK_GAPS.md) and fixed directly on `campfire-sdk`'s `dev` branch (maintaining Python + TypeScript parity).

### Explicit V1 Non-Goals
* **No 2D or 3D spatial Campfire rooms** (use `campfire-client` for virtual worlds).
* **No modular 2D/3D avatar clothing creator** (displays existing server profile avatars uploaded from desktop/web).
* **No server administration or moderation panels** (channel creation, invites, bans, federation peering stay in `campfire-client`).
* **No joining server voice/campfire rooms in V1** (V1 calls cover 1:1, Group, and Federated DM audio/video calls; server voice joins are a post-V1 option).
* **No server-side cross-server account association** (multi-account aggregation is strictly client-side to preserve zero-knowledge privacy and work across unpeered servers).

---

## 2. Runtime & Stack Architecture

**Stack:** **Tauri v2** (Rust core + WebView) + **Pure-Rust Post-Quantum Crypto** + **`@campfire/sdk`** + **`livekit-client` JS SFrame E2EE**.  
**Zero bundled Node.js sidecar** — the TypeScript frontend consumes `@campfire/sdk` directly via pluggable runtime adapters backed by Rust commands.

```mermaid
flowchart LR
    subgraph UI["Lightweight TypeScript Frontend (src/ — WebView)"]
        Views["Two-Tone Retro Shell & Pop-Out Windows\n(Virtualized Feed · Emoji Picker · B/I/U Composer)"]
        SDK["@campfire/sdk (CampfireClient)\n(Multi-Account Manager · TOFU · E2EE Envelopes)"]
        LK["livekit-client JS (SFrame E2EE)\n(1:1 / Group / Federated DM A/V + P2P DataChannel)"]
    end

    subgraph Core["Tauri v2 Rust Core (src-tauri/)"]
        PQC["Pure-Rust PQ Crypto Provider\n(ml-kem · ml-dsa · x25519 · ed25519 · aes-gcm · argon2)"]
        Net["PQ-TLS 1.3 HTTP + WS Bridge\n(reqwest + rustls X25519MLKEM768 + tokio-tungstenite)"]
        Proxy["Ephemeral Loopback WSS Proxy\n(127.0.0.1 — self-signed LAN LiveKit only)"]
        Store["Encrypted Multi-Account Keystore\n(OS Keyring default · opt-in Master Passphrase)"]
        OS["OS Shell Integration\n(System Tray · Notifications · Retro Audio · Multi-Window)"]
    end

    subgraph Servers["Campfire Deployments"]
        S1["Family Server (HTTPS / WSS / LiveKit)"]
        S2["Friends Server (HTTPS / WSS / LiveKit)"]
        LAN["LAN / Tailscale Server (tls internal + CA PEM)"]
    end

    Views --> SDK
    Views --> LK
    Views --> OS
    SDK -->|"CryptoProvider IPC"| PQC
    SDK -->|"fetchImpl / wsFactory IPC"| Net
    SDK -->|"PinStorage / AccountVault IPC"| Store
    Net -->|"PQ-TLS 1.3 (no CORS limits)"| S1
    Net -->|"PQ-TLS 1.3"| S2
    Net -->|"TOFU / Custom CA PEM"| LAN
    LK -->|"WSS + WebRTC SFrame E2EE"| S1
    LK -->|"WSS + WebRTC SFrame E2EE"| S2
    LK -->|"Loopback WSS"| Proxy
    Proxy -->|"Pinned TLS"| LAN
```

### Key Architectural Responsibilities

| Layer | Responsibility & Rationale |
| :--- | :--- |
| **Pure-Rust PQ Crypto Core** | Implements `mlkem768-mldsa65-aes256gcm-v1` using pure-Rust crates (`ml-kem`, `ml-dsa`, `x25519-dalek`, `ed25519-dalek`, `aes-gcm`, `hkdf`, `sha2`, `argon2`, `zeroize`). Eliminates C/`OpenSSL`/`liboqs` system packaging pain across Windows, macOS, Debian, Arch, and Fedora. Must pass 100% of `campfire-sdk/vectors/pqc_v1_vectors.json` and `p2p_file_v1_vectors.json` byte-for-byte. |
| **Rust PQ-TLS 1.3 Network Bridge** | Injects custom `fetchImpl` and `wsFactory` into `@campfire/sdk` over `reqwest` (`rustls` with `X25519MLKEM768`) and `tokio-tungstenite`. Required because `campfire-server` emits zero CORS headers for cross-origin WebView requests, and LAN/Tailscale deployments using Caddy `tls internal` require per-server SHA-384 cert pinning or custom CA PEM trust. |
| **LAN LiveKit Loopback Proxy** | Optional ephemeral `127.0.0.1` WebSocket proxy spawned **only** when a user joins a DM call hosted on a self-signed LAN server, enabling `livekit-client` inside the WebView to complete TLS-pinned LiveKit signaling without weakening OS cert verification. |
| **Encrypted Multi-Account Keystore** | Stores per-account device identity keys (`ik_sig_priv`, `dk_kem_priv`), cached `CEK`s, `refresh_token`, TOFU pins, and local meta-contacts encrypted at rest with `AES-256-GCM`. Auto-unlocks via **OS Native Keyring** (`keyring`: Linux Secret Service, macOS Keychain, Windows Credential Manager) by default, with an opt-in **Local Master Passphrase** mode (`Argon2id`-stretched) in Preferences. All secrets use `zeroize` on drop/lock. |
| **OS Integration** | System tray (`tray-icon`; `libayatana-appindicator3` / StatusNotifierItem on Linux) supporting minimize-to-tray, close-to-tray, unread badge, quick presence switcher (`Online` / `Idle` / `DND`), and Quit; native OS notifications (`tauri-plugin-notification`); toggleable retro sound cues; multi-window manager for pop-out chat and call windows. |
| **TypeScript UI + `@campfire/sdk`** | Directly consumes `@campfire/sdk` with zero Node.js runtime dependency. **Preact + Vite + TypeScript** (~4 KB reactive runtime), semantic CSS variables for Light/Dark/System themes, and a virtualized message list capping active DOM nodes at `<= 50`. |
| **Encrypted Local Message Cache** | Rust-managed **encrypted local SQLite cache** (`rusqlite`, `AES-256-GCM` encrypted rows, rolling window of the last `500` messages per conversation) delivering instant startup, offline scrollback, and local cross-account search with minimal disk/RAM overhead. |
| **LiveKit SFrame E2EE + P2P DataChannel** | Uses `livekit-client` with `ExternalE2EEKeyProvider` keyed by the 256-bit `MEK` from `joinDmCall()`. **Fail-closed:** refuses unencrypted media calls if SFrame E2EE is unavailable. If Linux WebKitGTK 4.1 lacks SFrame support on a target distro, adds a **Rust native LiveKit E2EE media bridge** in `src-tauri/` so calls work identically across Debian/Arch/Fedora without weakening E2EE. Also handles `RTCDataChannel` transport for `campfire-p2p-file-v1` direct large-file transfers. |

---

## 3. Multi-Account Identity, Server Onboarding & Registration

Each saved account is uniquely keyed by **`(normalized_server_url, username)`** — supporting multiple servers *and* multiple accounts on the same server (e.g., admin + personal alt).

### Flow A — Add Server & Sign In (Existing Account)
1. **Server Discovery & Pinning:** User enters server URL (and optionally attaches a LAN/self-signed CA PEM or pastes a TLS cert SHA-384 fingerprint). Client calls `GET /api/v1/info`, validates `pqc_suite_version == "mlkem768-mldsa65-aes256gcm-v1"` and the `1984`-byte `server_sig_public_key`, verifies the SHA-384 fingerprint against `TofuPinStore`, and prompts for TOFU confirmation on first contact (hard-blocks on pin mismatch).
2. **Challenge & Local KDF:** Client calls `POST /api/v1/auth/login-challenge` and derives `auth_secret` and `vault_key` locally via `Argon2id` using the server's `kdf_params_json` (in the Rust worker pool so the UI stays responsive).
3. **New Device Bundle Onboarding:** On first sign-in from the pager, generates a fresh per-device Hybrid PQ identity (`device_id`, `ik_sig`, `dk_kem`, `device_self_sig`, encrypted `device_label_ciphertext = "Campfire Pager"`) required by `POST /api/v1/auth/login` for unregistered `device_id`s.
4. **MFA Prompt (When Enabled):** If the server responds with `mfa_required`, displays an inline prompt accepting a 6-digit TOTP authenticator code or a single-use backup code.
5. **Vault Unwrap & Persist:** Unwraps `key_backup.password_wrapped_vault` locally with `vault_key`, stores the pager device keys + `refresh_token` in the local encrypted keystore, and opens the account's WebSocket. Displays a non-blocking banner if historical channel/DM messages need an existing logged-in device to wrap prior `CEK` epochs.

### Flow B — Add Server & Register New Account (Invite Code / Open / Server Password)
1. **Server Discovery & Pinning:** Identical to Flow A; inspects `GET /api/v1/info` for `require_invite` and `community_name`.
2. **Account Form:** User enters `username`, `display_name`, `password` (with confirmation), **`invite_code`** (required when `require_invite: true`, optional otherwise), optional `server_password` (if the server sets one), and optional `device_label`.
3. **24-Word BIP-39 Recovery Key & Spot-Check:** Generates Hybrid PQ keypairs and a 24-word BIP-39 Recovery Key (256-bit entropy), displays all 24 words with **Copy** and **Save Printable Backup**, and enforces a **3-word spot-check confirmation** (matching `campfire-client`'s `RegisterDialog`) before submission.
4. **Submit & Connect:** Calls `POST /api/v1/auth/register` with `auth_salt`, `auth_secret_b64`, `recovery_salt`, `recovery_auth_secret_b64`, `device_self_sig`, `password_wrapped_vault`, `recovery_wrapped_vault`, and optional `invite_code` / `server_password`. Persists the session + device keys locally and connects immediately.

### Flow C — Admin-Provisioned Account Claim (Supported Seam)
* Accepts a one-time admin claim token (`POST /api/v1/auth/claim-account`), reusing Flow B's client-side password + 24-word BIP-39 Recovery Key setup so the server never sees plaintext keys or passwords.

### Concurrent Multi-Account Session Manager
* Maintains one isolated `CampfireClient` + WebSocket per enabled account (Campfire allows up to `8` concurrent WS connections per user, so the pager coexists cleanly with desktop and web clients).
* **Proactive JWT Refresh:** Schedules `refreshSession()` + `reauthWs()` before access token expiry so long-lived pager connections never drop silently.
* **Reconnect Backoff:** Exponential jittered backoff with clear per-account status dots (`connected` / `reconnecting` / `auth_required` / `offline`).
* **Presence Sync:** Global presence selector (`Online`, `Idle`, `DND`) updates all connected accounts simultaneously by default, with an optional per-account override menu. Federated remote peers (`presence: null`) display as an unknown/hollow status dot rather than misleadingly showing offline.

---

## 4. UI/UX Design (Modern Retro Two-Tone Aesthetic)

Inspired by the clean two-tone minimalism of modern desktop apps (distinct rail surface vs. main canvas, subtle 1px hairline borders, rounded pill selections, crisp typography) combined with the warmth, speed, and muscle memory of classic AIM, ICQ, and Pidgin.

### Theme System
* Three modes stored in Preferences: **`system`** (default — follows OS light/dark preference live), **`dark`** (deep charcoal canvas + slightly lifted cool-slate sidebar), and **`light`** (warm white canvas + soft neutral sidebar).
* Implemented strictly with semantic CSS custom properties (`--bg-rail`, `--bg-canvas`, `--bg-elevated`, `--bg-input`, `--border-subtle`, `--text-primary`, `--text-muted`, `--accent`, `--accent-hover`, `--presence-online`, `--presence-idle`, `--presence-dnd`, `--presence-offline`, `--presence-unknown`, `--danger`, `--warning`). Zero hardcoded hex colors inside components.
* UI scale setting (`0.9×` to `1.5×`) matching `campfire-client`.

### Window Layout
* **Default:** Single unified two-tone window — collapsible left rail (~`260px`) + right active chat/call stage with compact tab strip for open conversations.
* **Optional Pop-Out Windows:** Right-click -> **Pop Out Chat**, header pop-out icon, or Preferences toggle (**Double-click opens in pop-out window**) launches an independent chat or call window anchored to the main session core (closing/hiding the main Buddy List window to the tray keeps popped-out chats and active calls alive, synced in real time via Tauri's Rust event bus).

### Sidebar Structure (`Buddies & DMs` | `Channels` Tabs)
* **Top Account Strip:** Aggregate presence dropdown (`Online` / `Idle` / `DND`), compact connected-server dots (hover for status/error, click for quick filter or reconnect), **`+` Add Account / Server**, and **Preferences** gear.
* **`Buddies & DMs` Tab:**
  * **Online Friends:** Server profile avatar (`GET /api/v1/users/{id}/avatar` with SHA-256 cache-busting and initials fallback), presence dot, display name, and compact server badge pill.
  * **Local Meta-Contacts (Pidgin-style):** Optional user-defined grouping merging duplicate friends across servers (e.g., `dave@family` + `dave@friends`) into one row in the encrypted local store. Routes to the highest-availability online account by default, with a subtle account switcher in the chat header and right-click submenu.
  * **Group DMs:** Active E2EE group threads with participant count, unread badge, and `+ New Group DM` button (create, add/leave member, encrypted rename).
  * **Pending Requests:** Incoming (`Accept` / `Decline`), outgoing (`Cancel`), and `Add Friend` input (`username` or `username@domain`).
  * **Offline Category (Collapsible):** Remembers collapsed/expanded state in Preferences; shows AIM/Pidgin-style counts (e.g., `Offline (4)`).
* **`Channels` Tab:**
  * Campfire text channels grouped under collapsible per-server headers with unread counters, mute icons, and full E2EE messaging.

### Interactions
* **Double-click** any friend, group DM, or channel -> open conversation (in-window tab or pop-out window per preference).
* **Right-click context menu:**
  * *Friend:* Open Chat · Pop Out Chat · Start Audio Call · Start Video Call · Send File (Encrypted) · Send Direct (P2P) · Verify Safety Fingerprint (TOFU) · Merge into / Split Meta-Contact · Mute / Unmute · Remove Friend · Block User.
  * *Group DM:* Open Chat · Pop Out Chat · Start Audio Call · Start Video Call · Send File (Encrypted) · Manage Members · Rename Group · Mute / Unmute · Leave Group.
  * *Channel:* Open Channel · Pop Out Chat · Mute / Unmute · Mark as Read.

### Chat Composer, Formatting & Emojis
* **Formatting:** Compact toolbar buttons + keyboard shortcuts:
  * `Ctrl/Cmd+B` -> `**bold**`
  * `Ctrl/Cmd+I` -> `*italic*`
  * `Ctrl/Cmd+U` -> `__underline__` *(note: `campfire-client` and `campfire-web` do not yet render `__underline__`; tracked as a follow-up alignment item once pager ships)*
  * Inline `` `code` `` and fenced code blocks rendered safely.
* **XSS-Safe Rendering:** Strips ASCII control characters, Unicode bidi overrides, and zero-width chars before parsing; builds safe DOM nodes via `textContent` / typed spans (never `innerHTML` with untrusted message text). Only `http://` and `https://` links are clickable.
* **Emoji Picker:** Searchable, categorized picker containing:
  * **Standard Unicode emojis** (bundled lightweight metadata table — zero network calls or external CDNs).
  * **Server Custom `:shortcodes:`** (fetched and decrypted client-side using the server emoji endpoints, scoped to the active conversation's server).

### File Transfers
* **Default ("Send File"):** Client-side EXIF/GPS stripping + bounded PNG/WebP thumbnail generation -> `AES-256-GCM` encryption (`encryptAttachmentBlob`) -> `uploadAttachment()`. Works even when the recipient is offline; respects server `max_upload_bytes`.
* **Explicit ("Send Direct (P2P)"):** Available in right-click menu and composer attach menu for direct large-file transfers via `campfire-p2p-file-v1` (PQ-signed signaling + `CFP2` 64 KiB `RTCDataChannel` streaming + strict monotonic index + `SHA-384` verification + key zeroing).
* **Smart Size Prompt:** If a user picks a file exceeding the server's `max_upload_bytes` and the peer is online, the pager offers to send it directly via P2P.

### E2EE Audio & Video Calls
* 1:1, Group, and Federated DM calls via `@campfire/sdk` (`ringDmCall`, `acceptDmCall`, `declineDmCall`, `endDmCall`, `joinDmCall`).
* Incoming call toast/modal with caller avatar, server badge, audio/video accept & decline buttons.
* Active call bar / optional pop-out call window with mic mute, camera toggle, speaker/mic/camera device pickers, participant tiles, and a visible **PQ/SFrame E2EE Lock** indicator.
* **Fail-Closed Media:** Refuses to connect unencrypted if SFrame E2EE (`ExternalE2EEKeyProvider` / `RTCRtpScriptTransform`) is unavailable.

### Preferences (Aligned with `campfire-client` `SettingsStore`)

| Category | Setting Keys | Default | Notes |
| :--- | :--- | :--- | :--- |
| **Appearance** | `theme_mode`, `ui_scale` | `"system"`, `1.0` | `system \| dark \| light`; scale `0.9–1.5`. |
| **Window & Tray** | `minimize_to_tray`, `close_to_tray`, `start_minimized`, `double_click_action`, `collapse_offline_group` | `true`, `true`, `false`, `"open_tab"`, `false` | `double_click_action`: `open_tab \| pop_out`. |
| **Notifications** | `notifications_enabled`, `hide_notification_previews`, `notify_dm`, `notify_mention`, `notify_friend_request`, `notify_call` | `true`, `false`, `true`, `true`, `true`, `true` | Master toggle + per-event controls; shows sender + short preview by default with opt-in hide toggle (and auto-hide when screen lock is detectable). |
| **Retro Sounds** | `sounds_enabled`, `sound_buddy_online`, `sound_buddy_offline`, `sound_message`, `sound_ring`, `sound_volume`, `mute_sounds_when_dnd` | `true`, `true`, `false`, `true`, `true`, `0.5`, `true` | Small bundled `.ogg`/`.wav` assets, zero external fetches. |
| **Audio & Video** | `input_device`, `output_device`, `video_device` | `"Default"` | Aligned with `campfire-client` `SettingsStore`. |
| **Security & Accounts** | `unlock_mode`, `sync_global_presence`, `account_overrides` | `"os_keyring"`, `true`, `{}` | `os_keyring \| master_passphrase`; TOFU fingerprint viewer. |

---

## 5. Secondary Objective: `campfire-sdk` & Documentation Testing Strategy

Every SDK issue encountered while building `campfire-pager` is:
1. Logged in [`SDK_GAPS.md`](./SDK_GAPS.md) with severity, affected SDK/doc surface, workaround (if any), and target phase.
2. Fixed directly on **`campfire-sdk` (`dev`)** with **1:1 Python + TypeScript parity**, unit tests, and documentation updates—keeping the pager free of permanent protocol hacks.

### Known Day-0 Gaps (Seeded in `SDK_GAPS.md`)
1. **Pluggable runtime adapters in `@campfire/sdk`:** Decouple `CryptoProvider`, `wsFactory`, and `PinStorage` so Node 24 stays zero-dep by default while Tauri/browser apps inject Rust/WASM PQ crypto and custom TLS/WS transports.
2. **Human auth & onboarding parity in `@campfire/sdk`:** Add `loginChallenge`, `register` (with `invite_code`, `server_password`, vaults, `device_self_sig`), `login` (with new-device bundle, `totp_code`, `backup_code`), `claimAccount`, `VaultManager`, and BIP-39 24-word recovery mnemonic helpers (plus fix Python `login()` to support new-device onboarding & `backup_code`).
3. **User avatars & directory helpers (Python + TS):** Add `getUserAvatar`, `uploadAvatar`, `deleteAvatar`, and `listUsers` (paginated).
4. **Custom server emojis (Python + TS):** Add `listCustomEmojis` and `downloadCustomEmojiBlob` (+ decrypt helper).
5. **Expanded `SDK_USER_GUIDE.md`:** Document human multi-account apps, server onboarding/registration, friends/DMs/read states, WS `presence`/`reauth`/`ping` control frames, and custom runtime adapter injection.
6. **Optional SDK doc/feature gaps discovered during Phases 0–5:** Appended live as encountered.

---

## 6. Memory Footprint Targets & Cross-Platform Build Matrix

### Memory & Performance Targets
* **Idle RSS (2–3 connected accounts, unified window):** Target `< 85 MB` (no bundled Node.js/Python runtime, no 3D GPU context).
  * **Phase 5 Measured Baseline (Arch Linux, Wayland, WebKitGTK 2.54.5, release build, 2026-12-27):** `31 MB` unstripped self-contained binary; host `VmRSS` `183,648 KiB` (~`179 MiB`, dominated by GTK3 + WebKitGTK 2.54.5 shared runtime/Wayland EGL buffers). Application JS/CSS bundle is `~224 kB` gzipped (`+102 kB` lazy SFrame E2EE worker chunk), zero polling loops, zero Node sidecar.
* **Chat Feed Virtualization:** Maximum `50` active DOM message rows per conversation view regardless of history length.
* **Bounded LRU Caches:** Profile avatars (`<= 8 MiB` / `128` entries), custom emojis (`<= 4 MiB`), image previews (`<= 16 MiB`), decrypted attachment buffers (`<= 32 MiB`).
* **Zero Polling Loops:** Event-driven WebSocket updates; timers limited to JWT refresh scheduling and reconnect backoff.

### Phase 5 Security Audit Summary
* **XSS & Theme Discipline:** Zero `innerHTML`, `dangerouslySetInnerHTML`, `outerHTML`, or `document.write` sinks; strict control/bidi/zero-width stripping and `http:`/`https:`-only URL validation verified by `test/chatFormat.test.ts`; zero hardcoded hex colors in React/Preact components.
* **Crypto & Zero-Knowledge:** Pure-Rust FIPS 203/204 byte-for-byte verified against `pqc_v1_vectors.json` & `p2p_file_v1_vectors.json`; `Zeroizing<[u8; 32]>` keystore master key; `zeroize()` across `pqc.rs` + `.fill(0)` on JS MEK/file keys; explicit first-contact TOFU confirmation & hard-block on mismatch; fail-closed SFrame E2EE check (`isE2EESupported()` + 32-byte `MEK`).
* **Transport & IPC:** CSP locked to `default-src 'self'`; forbidden WS query-string tokens rejected in both Rust (`net.rs`) and TS; custom CA PEM trust isolated per origin; LAN LiveKit loopback proxy binds `127.0.0.1:0` only for servers with a custom CA PEM and aborts on call exit.

### Cross-Platform Compilation & Packaging Matrix

| Platform / Distro | Native Build Dependencies | Package Outputs |
| :--- | :--- | :--- |
| **Windows 10/11** | Rust (MSVC toolchain), Node 24+ (build-time only), WebView2 runtime | `.msi`, `.exe` (NSIS) |
| **macOS (Apple Silicon & Intel)** | Xcode Command Line Tools, Rust, Node 24+ (build-time only) | `.app`, `.dmg` *(ad-hoc dev; code-signed/notarized for distribution)* |
| **Debian / Ubuntu** | `build-essential`, `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`, `libsecret-1-dev`, `pkg-config` | `.deb`, `AppImage` |
| **Arch Linux** | `base-devel`, `webkit2gtk-4.1`, `libayatana-appindicator`, `librsvg`, `libsecret`, `openssl`, `pkgconf` | `PKGBUILD` / native binary |
| **Red Hat / Fedora** | `gcc-c++`, `webkit2gtk4.1-devel`, `libayatana-appindicator-gtk3-devel`, `librsvg2-devel`, `openssl-devel`, `libsecret-devel`, `pkgconf-pkg-config` | `.rpm`, `AppImage` |

*(No `liboqs` or `OpenSSL 3.5+` runtime requirement is imposed on pager end users because PQ crypto runs in pure Rust.)*

---

## 7. Security Posture & Technical Risk Register

| ID | Risk | Severity | Mitigation |
| :--- | :--- | :--- | :--- |
| **R-SFRAME** | WebKitGTK 4.1 on older Debian/Fedora/Arch releases may lack `RTCRtpScriptTransform` / `livekit-client` SFrame E2EE support. | Critical | Run an explicit Phase 0 WebKitGTK SFrame smoke test. **Phase 0 Result (Arch Linux, WebKitGTK 2.54.5, 2026-12-27):** `hasRtpScriptTransform: true`, `hasCreateEncodedStreams: false`, `livekitE2eeSupported: true` (`debug` host RSS `182408` KiB; release RSS profiled in Phase 5). **Never** fall back to unencrypted media; keep fail-closed check for older distro WebKitGTK builds. |
| **R-CORS-TLS** | `campfire-server` sends no CORS headers for cross-origin WebView requests, and LAN servers use Caddy `tls internal` self-signed certs. | High | Route all REST/WS traffic through the Rust `reqwest` (`rustls` PQ-TLS) + `tokio-tungstenite` bridge with per-server CA PEM / TLS SHA-384 TOFU pinning; use ephemeral loopback WSS proxy only for self-signed LAN LiveKit signaling. |
| **R-PQC-PARITY** | Pure-Rust FIPS 203/204 (`ml-kem`/`ml-dsa`) byte layout or domain-separation mismatch against `campfire-server` / OpenSSL / `liboqs`. | High | Phase 0 `cargo test` must pass 100% of `campfire-sdk/vectors/pqc_v1_vectors.json` and `p2p_file_v1_vectors.json` byte-for-byte before building UI features. |
| **R-KEYRING** | Minimal Linux window managers or headless containers may lack a Secret Service keyring daemon. | Medium | Gracefully detect missing OS keyring and offer seamless switch to the `Argon2id`-backed Local Master Passphrase vault mode. |
| **R-TRAY-LINUX** | Wayland compositors (GNOME without AppIndicator extension, tiling WMs) handle system trays inconsistently. | Medium | Target `libayatana-appindicator3` / StatusNotifierItem; detect absent tray host so close-to-tray degrades safely to minimize-to-taskbar instead of hiding an unreachable window. |
| **R-MEM** | Multiple pop-out windows and image/avatar caches can inflate WebView RSS. | Medium | Prefer shared WebView contexts where supported, virtualize chat history, enforce strict LRU byte caps, and profile RSS during Phase 5 across 3 concurrent accounts. |
| **R-XSS** | Untrusted chat text or filenames could inject markup in the WebView. | High | Strict control/bidi/zero-width sanitization, safe DOM node rendering (`textContent` only — never `innerHTML`), CSP `default-src 'self'`, strict `http:`/`https:` link validation, and magic-byte + pixel-dimension caps on decrypted image previews. |
