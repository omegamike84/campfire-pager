# Campfire Pager — Implementation Roadmap

> **Branch Policy:** All active development targets `dev` in both `campfire-pager` and `campfire-sdk`, with clean phase-by-phase commits on `dev` (leaving `main` untouched and not pushing until review).  
> **Companion Docs:** [`BLUEPRINT.md`](./BLUEPRINT.md) · [`SDK_GAPS.md`](./SDK_GAPS.md) · [`../campfire-sdk/docs/SDK_USER_GUIDE.md`](../campfire-sdk/docs/SDK_USER_GUIDE.md)

---

## Phase 0 — SDK Pluggable Runtime Foundation & Tauri v2 / Pure-Rust PQ Core Bootstrap

**Goal:** Prove out the riskiest foundations before investing in UI polish: pure-Rust PQ wire parity, pluggable `@campfire/sdk` runtime adapters, WebKitGTK SFrame E2EE feasibility, and baseline memory footprint.

### Deliverables
* **SDK (`campfire-sdk` on `dev`) — Close Gaps `GAP-001` & `GAP-002`:**
  * Decouple `@campfire/sdk` `CryptoProvider`, `wsFactory`, and `PinStorage` while preserving zero-dependency Node 24+ defaults.
  * Add human auth & onboarding parity to `@campfire/sdk` (`loginChallenge`, `register`, `login` w/ new-device bundle + `totp_code`/`backup_code`, `claimAccount`, `VaultManager`, BIP-39 24-word mnemonic helper) and update Python `login()` for new-device onboarding + `backup_code`.
* **Pager (`campfire-pager` on `dev`):**
  * Scaffold Tauri v2 workspace (`src-tauri/` + Preact + Vite + TypeScript `src/` + `LICENSE` Apache-2.0).
  * Implement pure-Rust `CampfireCrypto` backend (`ml-kem`, `ml-dsa`, `x25519-dalek`, `ed25519-dalek`, `aes-gcm`, `hkdf`, `sha2`, `argon2`, `zeroize`) exposed via Tauri IPC to `@campfire/sdk`'s `CryptoProvider`.
  * Implement Rust PQ-TLS 1.3 HTTP + WebSocket bridge (`reqwest` + `rustls` `X25519MLKEM768` + `tokio-tungstenite`) with per-server custom CA PEM / TLS SHA-384 pinning.
  * Run **`R-SFRAME` smoke test** verifying WebKitGTK 4.1 `RTCRtpScriptTransform` / `livekit-client` `ExternalE2EEKeyProvider` availability on Linux and documenting fallback if needed.
  * Record baseline idle RSS of the empty Tauri v2 shell.

### Exit Criteria
* 100% pass on `campfire-sdk/vectors/pqc_v1_vectors.json` and `p2p_file_v1_vectors.json` in `cargo test`.
* `campfire-sdk` Python and TypeScript test suites pass 100% (existing zero-dep Node 24+ contract preserved).
* `R-SFRAME` smoke test result documented in `BLUEPRINT.md` / `SDK_GAPS.md`.
* Rust `fetchImpl` + `wsFactory` bridge fetches `GET /api/v1/info` from a local/dev `campfire-server` with zero CORS errors.

---

## Phase 1 — Multi-Account Keystore, Server Onboarding & Concurrent WebSocket Manager

**Goal:** Users can securely add multiple Campfire servers, sign into existing accounts, register new accounts (with invite codes and 24-word Recovery Key verification), and maintain resilient concurrent WebSocket sessions.

### Deliverables
* **Encrypted Multi-Account Keystore (Rust):**
  * Account records keyed by `(normalized_server_url, username)`.
  * Default **OS Native Keyring** auto-unlock (`keyring`: Secret Service / Keychain / Credential Manager).
  * Opt-in **Local Master Passphrase** mode (`Argon2id` + `AES-256-GCM`) with graceful automatic fallback if no OS keyring daemon is available (`R-KEYRING`).
* **Onboarding Wizard:**
  * **Add Server:** URL normalization, `GET /api/v1/info` discovery, optional LAN custom CA PEM / TLS SHA-384 pin, TOFU `server_sig_fingerprint_sha384` confirmation, hard-block on pin mismatch.
  * **Sign In (Existing Account):** `loginChallenge` -> Argon2id KDF -> fresh pager device bundle -> `login` (inline TOTP / backup code MFA prompt) -> local vault unwrap -> persist device keys & `refresh_token`. Non-blocking notice for missing historical `CEK`s.
  * **Register New Account:** `username`, `display_name`, `password` + confirm, `invite_code` (enforced when `require_invite: true`), optional `server_password`, 24-word BIP-39 Recovery Key display + Copy + Save Printable Backup + **3-word spot-check verification** before calling `register()`.
  * **Claim Account Seam:** One-time admin claim token flow (`claimAccount`).
* **Concurrent Session Manager (TS):**
  * Parallel `CampfireClient` + WS per enabled account.
  * Proactive JWT refresh (`refreshSession()`) + `reauthWs()` prior to expiry; jittered exponential reconnect backoff; per-account connection status indicator.
  * Global presence broadcast (`online` / `idle` / `dnd`) with optional per-account override; proper handling of `presence: null` for federated remote peers.

### Exit Criteria
* Connect 2+ distinct Campfire server accounts simultaneously (including at least 1 registered via invite code and 1 existing account with MFA tested).
* Restart app and verify OS keyring auto-unlock restores all sessions without re-entering passwords.
* Master passphrase lock/unlock round-trip tested; invalid password fails closed with zero secret leakage.
* `reauthWs()` keeps long-lived WS connections open across token rotation without dropping events.

---

## Phase 2 — Two-Tone Retro Shell, Consolidated Buddy List, Tray, Notifications & Preferences

**Goal:** Deliver the slick Antigravity-inspired two-tone retro AIM/ICQ/Pidgin desktop shell with consolidated friends/groups/channels, live presence, avatars, meta-contacts, tray integration, notifications, retro sounds, and preferences.

### Deliverables
* **SDK (`campfire-sdk` on `dev`) — Close Gap `GAP-003`:**
  * Add `getUserAvatar`, `uploadAvatar`, `deleteAvatar`, and paginated `listUsers` in Python + TypeScript SDKs with tests.
* **Two-Tone Theme System:**
  * Semantic CSS token variables supporting **`system`**, **`dark`**, and **`light`** themes + `ui_scale` (`0.9×–1.5×`).
* **Sidebar (`Buddies & DMs` | `Channels` Tabs):**
  * Top account strip: global presence selector, server status dots, `+ Add Account / Server`, Preferences gear.
  * Consolidated online friends with server profile avatars (SHA-256 cached, LRU bounded, initials fallback), status dots (`online`/`idle`/`dnd`/`offline`/`unknown`), and server badge pills.
  * **Collapsible Offline category** (state persisted in Preferences, displays counts).
  * Optional **Pidgin-style Local Meta-Contacts** (merge/split duplicate friends across servers, online-first routing + route switcher).
  * Pending friend requests (`Accept`/`Decline`/`Cancel`, `Add Friend` by `username` or `username@domain`).
  * `Channels` tab grouping text channels per server with unread counts and mute toggles.
  * Full right-click context menus + double-click action per user preference.
* **System Tray, Notifications & Retro Sounds:**
  * `tray-icon` integration with minimize-to-tray, close-to-tray, unread badge, presence submenu, and Quit (with `R-TRAY-LINUX` graceful fallback when no tray host exists).
  * Native OS notifications controlled by master + per-event toggles in Preferences, showing sender + short preview by default with a `hide_notification_previews` privacy toggle (and auto-hide when screen lock is detectable).
  * Toggleable bundled retro sound effects (buddy online/offline, message chime, call ringtone, volume slider, mute when `DND`).
* **Preferences Panel:**
  * Covers Appearance, Window & Tray, Notifications, Retro Sounds, Audio & Video defaults, and Security & Accounts (`os_keyring` vs. `master_passphrase`, account manager, global presence sync).

### Exit Criteria
* Friends from 2+ servers appear consolidated with accurate live presence, avatars, and server badges; federated remote peers show `unknown` instead of `offline`.
* Offline category collapses/expands and persists across restarts.
* Meta-contact merge/split works locally without server changes.
* Light, Dark, and System themes switch live with zero hardcoded component colors.
* Tray minimize/close, OS notifications, and retro sound toggles all work and persist cleanly.

---

## Phase 3 — E2EE Chat Engine, Formatting (`B`/`I`/`U`), Emoji Picker, Group DMs, Channels & Pop-Out Windows

**Goal:** Complete end-to-end encrypted messaging across 1:1 DMs, Group DMs, and Campfire text channels with retro-modern polish, rich formatting, Unicode + custom emojis, read states, and optional pop-out windows.

### Deliverables
* **SDK (`campfire-sdk` on `dev`) — Close Gap `GAP-004`:**
  * Add `listCustomEmojis` and `downloadCustomEmojiBlob` (+ decrypt helper) in Python + TypeScript SDKs with tests.
* **Virtualized E2EE Chat View:**
  * Recycling virtualized list (`<= 50` active DOM rows) backed by a Rust encrypted local SQLite cache (`rusqlite`, `AES-256-GCM` rows, rolling window of last `500` messages per conversation + local cross-account search), reply quotes, timestamps, edit/delete own messages, unread dividers, and live `CEK` rotation handling.
  * Strict XSS-safe sanitizer/renderer (strips control/bidi/zero-width chars, `textContent`-only DOM nodes, validated `http:`/`https:` links only).
* **Composer, Minimal Formatting & Emoji Picker:**
  * Toolbar + shortcuts: `Ctrl/Cmd+B` (`**bold**`), `Ctrl/Cmd+I` (`*italic*`), `Ctrl/Cmd+U` (`__underline__`), inline/fenced code.
  * Searchable categorized picker combining bundled **standard Unicode emojis** and server-decrypted **custom `:shortcodes:`** for the active server.
* **Group DMs, Text Channels & Trust:**
  * Full Group DM lifecycle (create, add/leave member, encrypted group rename).
  * Text-channel messaging under the `Channels` tab with unread badges, `markChannelRead`, and `setChannelMute`.
  * **Verify Safety Fingerprint (TOFU)** dialog displaying peer `SHA-384` `ik_sig_pub` fingerprint and alerting loudly on key change.
* **Pop-Out Chat Windows:**
  * Independent pop-out chat windows anchored to the main session core (closing/hiding the Buddy List to tray keeps popped-out chats and active calls alive), synced via Rust event bus.

### Exit Criteria
* Send/receive verified PQ-signed E2EE messages across 1:1 DMs, federated DMs, Group DMs, and text channels on multiple accounts.
* `**bold**`, `*italic*`, `__underline__`, Unicode emojis, and server custom `:shortcodes:` render cleanly with zero XSS vectors (verified via unit tests).
* Double-click opens in-window tab or pop-out window per Preferences.
* Unread counters, mark-as-read, and mute persist across restarts.

---

## Phase 4 — E2EE Audio/Video Calls & File Transfers (Attachments + Direct P2P)

**Goal:** Enable encrypted 1:1, Group, and Federated DM voice/video calls and seamless file transfers via server attachments and direct P2P.

### Deliverables
* **E2EE Audio & Video Calls (`livekit-client` SFrame):**
  * Full lifecycle: `ringDmCall` -> incoming call toast/modal + ringtone -> `acceptDmCall` / `declineDmCall` -> `joinDmCall` (256-bit `MEK` SFrame E2EE) -> `endDmCall`.
  * Active call view (inline or pop-out call window) with mic mute, camera toggle, input/output/camera device pickers, participant tiles, and visible PQ/SFrame lock badge.
  * Ephemeral Rust loopback WSS proxy activated only for self-signed LAN LiveKit hosts.
  * Fail-closed behavior if SFrame E2EE is unavailable (`R-SFRAME`; contingency: Rust native LiveKit E2EE media bridge in `src-tauri/`).
* **Encrypted Server Attachments (Default "Send File"):**
  * Client-side EXIF/GPS stripping + bounded PNG/WebP preview generation (magic-byte + pixel-dimension caps on decode).
  * `encryptAttachmentBlob` -> `uploadAttachment` -> `downloadAttachment` (including blind-proxied federated DM attachments).
* **Direct P2P Large-File Transfers (`campfire-p2p-file-v1`):**
  * Explicit right-click / composer **"Send Direct (P2P)"** action + automatic prompt offering P2P when a file exceeds server `max_upload_bytes` and the peer is online.
  * PQ-signed ephemeral signaling (`sendP2pSignalEncrypted` / `decryptP2pSignalEvent`), `RTCDataChannel` `CFP2` 64 KiB streaming, strict monotonic index, `SHA-384` integrity verification, progress bar, cancel button, and key zeroing.

### Exit Criteria
* 1:1 and Group DM audio and video calls work end-to-end with verified SFrame E2EE active.
* Encrypted image/file attachments send/receive offline and inline previews display safely with EXIF stripped.
* Direct P2P file transfer succeeds between two online peers with matching `SHA-384` and graceful cancellation/failure recovery.

---

## Phase 5 — Hardening, Memory Profiling, SDK Docs Completion & Cross-Platform Packaging

**Goal:** Validate low memory usage, security invariants, complete `campfire-sdk` documentation updates, and deliver reproducible build/packaging instructions for Windows, macOS, Debian/Ubuntu, Arch, and Red Hat/Fedora.

### Deliverables
* **Memory & Performance Profiling:**
  * Measure idle RSS with 2–3 concurrent accounts connected (target `< 85 MB`) and verify bounded LRU caches + zero leaks across repeated pop-out open/close and call start/stop cycles.
* **Security Review:**
  * Audit CSP headers, IPC command allowlists, XSS sanitizer, `zeroize` coverage, TOFU pin enforcement, custom CA handling, and attachment decode bounds.
* **SDK & Docs Closure (`GAP-005` + any gaps found in Phases 0–4):**
  * Resolve or explicitly defer every item in [`SDK_GAPS.md`](./SDK_GAPS.md).
  * Expand [`campfire-sdk/docs/SDK_USER_GUIDE.md`](../campfire-sdk/docs/SDK_USER_GUIDE.md) with human multi-account client guide, onboarding/invite-code registration, friends/DMs/read states, WS control frames, avatars/emojis, and pluggable runtime adapter docs.
  * Add follow-up note / PR checklist for aligning `__underline__` rendering in `campfire-client` and `campfire-web`.
* **Cross-Platform Build & Packaging:**
  * Tauri bundle config + CI/build guide covering:
    * **Windows** (`.msi` / `.exe` via WebView2)
    * **macOS** (`.app` / `.dmg` via WKWebView)
    * **Linux — Debian/Ubuntu** (`.deb` / `AppImage`)
    * **Linux — Arch** (`PKGBUILD` / native build)
    * **Linux — Red Hat/Fedora** (`.rpm` / `AppImage`)

### Exit Criteria
* All automated unit/integration tests pass across `campfire-pager` (Rust + TS) and `campfire-sdk` (Python + TS).
* Idle RSS target met or documented with exact measurements.
* Packaging recipes verified locally on Arch Linux, with clean Tauri build specs/docs for Debian/Ubuntu, Fedora, Windows, and macOS.
* Every row in `SDK_GAPS.md` is closed (`Fixed` or `Deferred` with rationale).
