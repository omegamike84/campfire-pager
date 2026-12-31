# Campfire Pager (`campfire-pager`) — ARCHIVED

> **ARCHIVED / SUPERSEDED (Phase 30 — 2026-12-31):** Standalone `campfire-pager` has been retired and consolidated directly into **`campfire-desktop`** as a 1-click toggleable **Pager Mode** (`Ctrl+Shift+P` / `Cmd+Shift+P`, system tray toggle, or `campfire-desktop --pager`).
>
> Use **`campfire-desktop`** for all new installations, builds, and updates. It provides the same compact multi-account buddy-list and scoped pop-out chat workflow while sharing a single `desktop.db` Post-Quantum vault, `device_id`, and live call/DM session with full 3-pane Desktop Mode. Automated CI checks for this repository have been disabled.

Open-source (`Apache-2.0`), lightweight AIM/ICQ/Pidgin-inspired multi-account desktop pager for **Campfire**. Built with **Tauri v2**, **Preact**, **Pure-Rust Post-Quantum Cryptography (`campfire-tauri-core`)**, and **`@campfire/sdk/browser`**.

- **Current Milestone:** Phase 20 Complete (Full V2 Opaque-Handle Parity, Streaming File IPC, Recovery Flow, and Relayed 1:1 Calls)
- **Protocol:** `campfire-server/PROTOCOL.md` v0.25
- **PQC Suite:** `mlkem768-mldsa65-aes256gcm-v1`

End users require zero `liboqs`, OpenSSL 3.5+, Godot, Python, or Node.js runtime dependencies.

---

## Key Features

- **Compact Buddy-List UX:** Uses a low-overhead buddy list, tabbed chat windows, system tray notifications, global Push-to-Talk keybind capture, and a live microphone input meter.
- **Pure-Rust PQ Crypto and TLS (`campfire-tauri-core`):** Implements `X25519 + ML-KEM-768` (`fips203`), `Ed25519 + ML-DSA-65` (`fips204`), `AES-256-GCM`, and `Argon2id` in pure Rust with PQ-hybrid TLS 1.3 (`rustls` + `aws_lc_rs` + `prefer-post-quantum`).
- **Opaque Key Handles (V2 Security Boundary):** Keeps all private keys in Rust memory (`CFKHv1` handles). Uses `store_list_accounts_sealed` and `store_prune_channels` so the WebView JavaScript layer never sees raw secrets.
- **Zero-RAM Disk-Streamed Files and Native Drag-and-Drop:** Streams encrypted attachment downloads and `campfire-p2p-file-v1` (`CFP2`) transfers straight to disk. Supports native OS file drag-and-drop uploads.
- **Virtualized Message Feed:** Renders at most 60 DOM rows (`computeVirtualWindow <= 60`) for low memory use in long chats.
- **Post-Quantum DMs, Recovery, and Relayed Calls:** Supports two-sided `PQXDH + SPQR` 1:1 ratchets, Deniable DMs, Reachability policies, PQ Contact Cards, enumeration-safe `/api/v1/auth/recovery/params` Recover mode, and zero-IP-disclosure relayed 1:1 federated calls with TURN-only `rtcConfig`.
- **9 Built-In Themes + System (Auto):** Includes compact **Pager Dark** (`pager_dark`) and **Pager Light** (`pager_light`) themes alongside all standard Campfire themes.

---

## Prerequisites (Building From Source)

- **Node.js:** `24.0+` and `npm`
- **Rust:** Stable toolchain (`rustup`, `cargo`, `rustc`)
- **System build libraries:** Platform WebView2 / WebKit2GTK, `cmake`, `pkg-config`, and keyring libraries. Read [`PACKAGING.md`](./PACKAGING.md) for exact Linux (`Arch`, `Debian/Ubuntu`, `Fedora`), Windows, and macOS dependency commands.
- **Sibling `campfire-sdk` checkout:** `campfire-pager` links `@campfire/sdk` (`file:../campfire-sdk/ts`) and `campfire-tauri-core` (`../../campfire-sdk/rust/campfire-tauri-core`).

Place both repositories in the same parent folder:

```text
parent-dir/
├── campfire-sdk/
└── campfire-pager/
```

---

## Clone the Repository

1. Clone `campfire-sdk` (`main` for releases, or `dev` for active development):

```bash
git clone --branch main https://github.com/omegamike84/campfire-sdk.git
```

2. Clone `campfire-pager` next to `campfire-sdk`:

```bash
git clone --branch main https://github.com/omegamike84/campfire-pager.git
cd campfire-pager
```

To use a specific release tag instead of `main`, run `git checkout <release-tag>` in both repositories.

---

## Install and Compile

### 1. Install Dependencies and Build the Frontend

```bash
npm install
npm run build
```

### 2. Run Verification Tests

Run both the TypeScript unit tests and the Rust backend tests:

```bash
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

### 3. Run in Development Mode

```bash
npm run tauri dev
```

Run the automated startup smoke check:

```bash
npm run smoke
```

### 4. Compile a Release Binary or Installer

Build a native release binary with embedded assets:

```bash
npm run build
cd src-tauri && cargo build --release --locked --features tauri/custom-protocol
cd ..
```

Or build platform installer bundles (`.deb`, `.rpm`, `AppImage`, `.msi`, `.exe`, `.dmg`):

```bash
npx tauri build
```

On Arch Linux, you can build and install with `PKGBUILD`:

```bash
cd packaging/arch && makepkg -si
```

Read [`PACKAGING.md`](./PACKAGING.md) for per-OS bundle flags and packaging notes.

---

## Upgrade After a Release

### Upgrade a Pre-Built Release

1. Close Campfire Pager.
2. Download the new release package for your OS and verify its checksum.
3. Install the new package (or replace the AppImage / `.app` bundle).
4. Start Campfire Pager. Sealed multi-account vaults and preferences stay intact.

### Upgrade From Source

1. Close Campfire Pager.
2. Fetch and pull the latest `main` branch (or check out a release tag) in both `campfire-sdk` and `campfire-pager`:

```bash
git -C ../campfire-sdk fetch origin && git -C ../campfire-sdk checkout main && git -C ../campfire-sdk pull --ff-only origin main
git fetch origin && git checkout main && git pull --ff-only origin main
```

3. Update dependencies, rebuild, and run tests:

```bash
npm install
npm run build
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

4. Rebuild your release binary or installer (`npx tauri build` or `cd packaging/arch && makepkg -si`).

---

## License

Apache License 2.0 — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
