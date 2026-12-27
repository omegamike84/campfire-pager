# Campfire SDK & Documentation Gap Tracker

Live log of gaps discovered while designing and building `campfire-pager` against [`campfire-sdk`](../campfire-sdk) and [`SDK_USER_GUIDE.md`](../campfire-sdk/docs/SDK_USER_GUIDE.md).

**Workflow:** Log every gap here first, then fix directly on `campfire-sdk` (`dev`) with 1:1 Python + TypeScript parity, tests, and doc updates.

| ID | Area | Surface | Gap Description | Target Phase | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GAP-001` | Runtime Portability | `@campfire/sdk` (`ts/src/crypto.ts`, `ts/src/client.ts`) | TypeScript SDK directly imports `node:crypto` and `node:fs` (`TofuPinStore`, `connectWs`). Cannot run inside a Tauri WebView or browser without a Node sidecar. Needs pluggable `CryptoProvider`, `wsFactory`, and `PinStorage` interfaces while keeping Node 24+ zero-dep defaults. | Phase 0 | Fixed (`campfire-sdk` `36101f7`, `f09d727`) |
| `GAP-002` | Human Auth & Onboarding | `@campfire/sdk` (`ts/`) + Python (`python/`) | `@campfire/sdk` lacks `loginChallenge`, `register` (with `invite_code`, `server_password`, vaults, `device_self_sig`), `login` (with new-device bundle, `totp_code`, `backup_code`), `claimAccount`, `VaultManager`, and 24-word BIP-39 recovery mnemonic helpers. Python `login()` also lacks new-device bundle registration and `backup_code` MFA support. | Phase 0 | Fixed (`campfire-sdk` `36101f7`, `f09d727`) |
| `GAP-003` | Avatars & User Directory | Python + TS SDKs | Both SDKs lack `getUserAvatar` (`GET /api/v1/users/{id}/avatar`), `uploadAvatar` (`PUT /api/v1/users/me/avatar`), `deleteAvatar` (`DELETE /api/v1/users/me/avatar`), and paginated `listUsers` (`GET /api/v1/users`). | Phase 2 | Fixed (`campfire-sdk` `dev`) |
| `GAP-004` | Custom Server Emojis | Python + TS SDKs | Both SDKs lack `listCustomEmojis` (`GET /api/v1/emojis`) and `downloadCustomEmojiBlob` (`GET /api/v1/emojis/{id}/blob`) + client-side `AES-256-GCM` decrypt helper for `:shortcode:` rendering in the emoji picker and chat feed. | Phase 3 | Fixed (`campfire-sdk` `dev`) |
| `GAP-005` | Documentation | `campfire-sdk/docs/SDK_USER_GUIDE.md` | Guide is heavily skewed toward bots and omits human multi-account client flows: server discovery/TOFU onboarding, invite-code registration & BIP-39 recovery, MFA login, friends/DMs/read states, outbound WS `presence`/`reauth`/`ping` frames, avatars/emojis, and pluggable runtime adapters. | Phase 5 | Open |
| `GAP-006` | Formatting Parity (Cross-Client) | `campfire-client` & `campfire-web` | Pager supports `**bold**`, `*italic*`, and `__underline__`, while `campfire-client` (`chat_markdown.gd`) and `campfire-web` (`sanitize.js`) currently support bold/italic/code without underline. Track follow-up alignment PRs after pager V1. | Post-V1 | Open |
