# Campfire SDK & Documentation Gap Tracker

Live log of gaps discovered while designing and building `campfire-pager` against [`campfire-sdk`](../campfire-sdk) and [`SDK_USER_GUIDE.md`](../campfire-sdk/docs/SDK_USER_GUIDE.md).

**Workflow:** Log every gap here first, then fix directly on `campfire-sdk` (`dev`) with 1:1 Python + TypeScript parity, tests, and doc updates.

| ID | Area | Surface | Gap Description | Target Phase | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GAP-001` | Runtime Portability | `@campfire/sdk` (`ts/src/bytes.ts`, `provider.ts`, `portable_client.ts`, `browser.ts`) | TypeScript SDK directly imported `node:crypto` and `node:fs` (`TofuPinStore`, `connectWs`). Added zero-`node:*`, zero-`Buffer` `@campfire/sdk/browser` entrypoint with pluggable `CampfireCryptoProvider`, `fetchImpl`, `wsFactory`, and `PinStorage` adapters while preserving Node 24+ zero-dep defaults. | Phase 0 | Fixed (`campfire-sdk` `36101f7`, `f09d727`) |
| `GAP-002` | Human Auth & Onboarding | `@campfire/sdk` (`ts/`) + Python (`python/`) | Added `loginChallenge`, `register` (with `invite_code`, `server_password`, vaults, `device_self_sig`), `login` (with new-device bundle, `totp_code`, `backup_code`, `MfaRequiredError`), `claimAccount`, and 24-word BIP-39 recovery mnemonic helpers + 3-word spot check. Upgraded Python `login()` for new-device onboarding & `backup_code` MFA. | Phase 0 | Fixed (`campfire-sdk` `36101f7`, `f09d727`) |
| `GAP-003` | Avatars & User Directory | Python + TS SDKs | Added `UserDirectoryEntry`, `UserDirectoryPage`, `AvatarResult`, `list_users`/`listUsers` (cursor-paginated), `get_user_avatar`/`getUserAvatar` (with ETag / HTTP `304`), `upload_avatar`/`uploadAvatar`, and `delete_avatar`/`deleteAvatar` across Python, Node TS, and Portable TS clients. | Phase 2 | Fixed (`campfire-sdk` `0cf79cc`) |
| `GAP-004` | Custom Server Emojis | Python + TS SDKs | Added `CustomEmoji`, `list_custom_emojis`/`listCustomEmojis`, `download_custom_emoji_blob`/`downloadCustomEmojiBlob`, and verify-before-decrypt `decrypt_custom_emoji`/`decryptCustomEmoji` (PROTOCOL.md §3.7) across Python, Node TS, and Portable TS clients. | Phase 3 | Fixed (`campfire-sdk` `c0f0a6c`) |
| `GAP-005` | Documentation | `campfire-sdk/docs/SDK_USER_GUIDE.md` | Added Section 18 ("Building a Human Multi-Account Client (`@campfire/sdk/browser`)") covering pluggable adapters, explicit first-contact TOFU, invite-code registration & BIP-39 spot check, MFA new-device login, friends/DMs/read states, WS control frames, ETag avatars, and custom emojis. | Phase 5 | Fixed (`campfire-sdk` `b1ffee2`) |
| `GAP-006` | Formatting Parity (Cross-Client) | `campfire-client` & `campfire-web` | Pager supports `**bold**`, `*italic*`, and `__underline__`, while `campfire-client` (`chat_markdown.gd`) and `campfire-web` (`sanitize.js`) currently support bold/italic/code without underline. | Post-V1 | Deferred (Post-V1) |

## Additional Subtle Findings Caught During Integration
- **Pure-Rust PQ Vector Parity:** Test vectors caught 4 exact wire-format details in our Rust `pqc.rs` implementation (`combine_kem_secrets` HKDF info is `kem_ciphertext || dk_kem_pub`; `derive_p2p_signal_key` omits `transfer_id`; `derive_obj_key` uses `nonce` as HKDF salt; attachment `sha384_hex` hashes plaintext). All fixed and locked by byte-for-byte `cargo test` vector tests.
- **TS SDK `updateGroupDmName` & `sendP2pSignalEncrypted` Ergonomics:** `updateGroupDmName` takes pre-encrypted `(nameCiphertextB64, nameNonceB64)` rather than plaintext + CEK, and `CampfirePortableClient.uploadAttachment` accepts `(channelId, ciphertext, attachmentId?)` while `sendP2pSignalEncrypted` expects a JSON object `payload`. Documented clearly in `SDK_USER_GUIDE.md` §18.
- **Post-V1 `GAP-006` Alignment Checklist:**
  - [ ] Add `__underline__` parsing/rendering to `campfire-client/scripts/ui/chat_markdown.gd` (with unit tests).
  - [ ] Add `__underline__` safe span rendering to `campfire-web/src/sanitize.js` (with unit tests).
