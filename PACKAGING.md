# Campfire Pager — Cross-Platform Build & Packaging Guide

Because `campfire-pager` implements Campfire's Hybrid PQ cryptography in **pure Rust** (`fips203`/`fips204`), uses pure-Rust TLS (`rustls` + `ring`) and bundled SQLite (`rusqlite/bundled`), and ships as a zero-Node-sidecar Tauri v2 desktop binary, end users never need Node.js, Python, `liboqs`, or OpenSSL 3.5+ installed.

## Workspace Layout Prerequisite (All Platforms)

`campfire-pager` links `@campfire/sdk` from a sibling checkout (`"file:../campfire-sdk/ts"` in `package.json`). Ensure `campfire-sdk` is cloned next to `campfire-pager` before running `npm install`:

```text
parent-dir/
├── campfire-sdk/
└── campfire-pager/
```

## 1. Arch Linux (`PKGBUILD`)

### Runtime / Build Dependencies
```bash
sudo pacman -S --needed base-devel webkit2gtk-4.1 libayatana-appindicator librsvg libsecret openssl pkgconf nodejs npm rust
```

### Build & Install
```bash
# Direct release build
npm install
npm run build
cd src-tauri && cargo build --release --offline --features tauri/custom-protocol

# Or via PKGBUILD
cd packaging/arch && makepkg -si
```

*(Optional: install `patchelf` if generating AppImages on Arch.)*

## 2. Debian / Ubuntu (`.deb`, `AppImage`)

### Build Dependencies
```bash
sudo apt update
sudo apt install -y build-essential libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
  librsvg2-dev libssl-dev libsecret-1-dev pkg-config curl file
```

### Bundle
```bash
npm install
npx tauri build --bundles deb,appimage
```
Outputs appear under `src-tauri/target/release/bundle/deb/` and `bundle/appimage/`.

## 3. Red Hat / Fedora (`.rpm`, `AppImage`)

### Build Dependencies
```bash
sudo dnf install -y gcc-c++ webkit2gtk4.1-devel libayatana-appindicator-gtk3-devel \
  librsvg2-devel openssl-devel libsecret-devel pkgconf-pkg-config rpm-build
```

### Bundle
```bash
npm install
npx tauri build --bundles rpm,appimage
```
Outputs appear under `src-tauri/target/release/bundle/rpm/` and `bundle/appimage/`.

## 4. Windows 10 / 11 (`.msi`, `.exe`)

### Prerequisites
- Visual Studio Build Tools 2022 ("Desktop development with C++")
- Rust MSVC toolchain (`rustup default stable-x86_64-pc-windows-msvc`)
- Node.js 24+ (build time only)
- WebView2 Runtime (preinstalled on Windows 11; bootstrapped automatically by Tauri NSIS/WiX installers on Windows 10)

### Bundle
```powershell
npm install
npx tauri build --bundles msi,nsis
```
Outputs appear under `src-tauri/target/release/bundle/msi/` and `bundle/nsis/`.

## 5. macOS — Apple Silicon & Intel (`.app`, `.dmg`)

### Prerequisites
- Xcode Command Line Tools (`xcode-select --install`)
- Rust toolchain + Node.js 24+ (build time only)

### Bundle
```bash
npm install
npx tauri build --bundles app,dmg
```
Outputs appear under `src-tauri/target/release/bundle/macos/` and `bundle/dmg/`.
For public distribution outside local development, configure Apple Developer signing & notarization via `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, and `APPLE_PASSWORD` environment variables.
