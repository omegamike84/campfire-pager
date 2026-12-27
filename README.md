# Campfire Pager

Lightweight, modern-retro, multi-account desktop pager for [Campfire](../campfire-server) inspired by AIM, ICQ, and Pidgin.

- **Zero-Knowledge NIST Post-Quantum E2EE:** Pure-Rust `mlkem768-mldsa65-aes256gcm-v1` (`fips203`, `fips204`, `x25519-dalek`, `ed25519-dalek`, `aes-gcm`, `argon2`, `zeroize`) — zero `liboqs` or OpenSSL 3.5+ runtime dependency.
- **Multi-Account Aggregation:** Connect to multiple Campfire servers & accounts concurrently (keyed by `(normalized_server_url, username)`), including existing accounts (TOTP/backup MFA + new-device onboarding), invite-code registration (24-word BIP-39 recovery + 3-word spot check), and admin-provisioned claim tokens.
- **Consolidated Buddy List & Channels:** Server profile avatars (ETag/LRU), live presence (with hollow `unknown` dots for federated peers), optional local Pidgin-style meta-contacts, collapsible Offline category, Group DMs, Campfire text channels, right-click context menus, and double-click open/pop-out.
- **Rich Safe Messaging:** Virtualized chat feed (`<= 50` DOM rows), encrypted local SQLite cache (rolling 500 messages/conversation + cross-account search), fault-tolerant paginated history sync (`25 / 50 / 100` recent messages on open, post, or WS reconnect + on-demand "Load older messages" + collapsed missing-epoch notice), `**bold**`, `*italic*`, `__underline__`, code blocks, Unicode + decrypted server custom `:shortcodes:` emoji picker, and strict XSS-safe rendering.
- **E2EE Calls & File Transfers:** Fail-closed `livekit-client` SFrame E2EE 1:1/Group/Federated DM audio & video calls (plus ephemeral loopback WSS proxy for LAN self-signed certs), EXIF-stripped encrypted attachments, and explicit direct P2P (`campfire-p2p-file-v1`) transfers with auto-prompt above server limits.
- **Two-Tone Retro-Modern UX:** Antigravity-inspired Light / Dark / System themes, Compact Pager Mode vs Full Mode layout toggle, UI scaling (`0.9–1.75×`, default `1.15×`), inline SVG iconography, colored status picker, system tray minimize/close-to-tray (with graceful Linux fallback), configurable OS notifications with privacy toggle, and toggleable CC0 Kenney retro sounds.

## Development

```bash
# Prerequisites: Node 24+, Rust toolchain, sibling ../campfire-sdk checkout,
# and platform WebView deps (see PACKAGING.md for Linux, Windows, and macOS).
npm install
npm run build
npm test

cd src-tauri
cargo test --offline
cargo build --release --offline --features tauri/custom-protocol
```

## License

Apache-2.0 — see [LICENSE](./LICENSE). Bundled CC0 sound credits are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
