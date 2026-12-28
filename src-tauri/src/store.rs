//! Encrypted multi-account keystore & local rolling message cache (`pager.db`).
//!
//! Security model:
//! - A random 32-byte `master_key` encrypts sensitive rows (`accounts`, `tofu_pins`,
//!   `meta_contacts`, `cached_messages`) with AES-256-GCM and table/key-scoped AAD.
//! - Default unlock mode is `os_keyring` (stores hex master key in OS native keyring).
//! - Opt-in `master_passphrase` mode wraps `master_key` with an Argon2id-derived KEK.
//! - When no OS Secret Service / keyring daemon is available (`R-KEYRING`), the store
//!   reports `keyring_available: false` and cleanly guides setup into `master_passphrase` mode.
//! - `master_key` is stored in `Zeroizing<[u8; 32]>` and wiped on lock/drop.

use crate::pqc::{aead_decrypt, aead_encrypt, random_bytes_vec, AES256GCM_NONCE_LEN};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "org.campfire.pager";
const KEYRING_USER: &str = "master_key";
const META_FILENAME: &str = "keystore_meta.json";
const DB_FILENAME: &str = "pager.db";
const DEFAULT_MAX_MESSAGES_PER_CONV: i64 = 500;
const LOCAL_ARGON2_MEM_KIB: u32 = 65_536;
const LOCAL_ARGON2_TIME: u32 = 3;
const LOCAL_ARGON2_PAR: u32 = 4;

const AAD_ACCOUNT_PREFIX: &[u8] = b"campfire-pager-account-v1|";
const AAD_PIN_PREFIX: &[u8] = b"campfire-pager-pin-v1|";
const AAD_META_PREFIX: &[u8] = b"campfire-pager-meta-v1|";
const AAD_MSG_PREFIX: &[u8] = b"campfire-pager-msg-v1|";
const AAD_KEY_WRAP: &[u8] = b"campfire-pager-master-wrap-v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnlockMode {
    OsKeyring,
    MasterPassphrase,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeystoreMeta {
    pub version: u32,
    pub mode: UnlockMode,
    pub kdf_salt_b64: Option<String>,
    pub kdf_memory_kib: u32,
    pub kdf_time_cost: u32,
    pub kdf_parallelism: u32,
    pub wrapped_master_key_b64: Option<String>,
}

impl Default for KeystoreMeta {
    fn default() -> Self {
        Self {
            version: 1,
            mode: UnlockMode::OsKeyring,
            kdf_salt_b64: None,
            kdf_memory_kib: LOCAL_ARGON2_MEM_KIB,
            kdf_time_cost: LOCAL_ARGON2_TIME,
            kdf_parallelism: LOCAL_ARGON2_PAR,
            wrapped_master_key_b64: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct KeystoreStatusDto {
    pub initialized: bool,
    pub unlocked: bool,
    pub mode: UnlockMode,
    pub keyring_available: bool,
    pub auto_unlock_error: Option<String>,
    pub account_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedMessageDto {
    pub account_key: String,
    pub channel_id: String,
    pub message_id: String,
    pub author_id: String,
    pub author_name: String,
    pub epoch: i64,
    pub created_at: String,
    pub edited_at: Option<String>,
    pub reply_to_id: Option<String>,
    pub message_type: String,
    pub body_json: String,
    pub search_text: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHitDto {
    pub account_key: String,
    pub channel_id: String,
    pub message_id: String,
    pub author_name: String,
    pub created_at: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSummaryDto {
    pub account_key: String,
    pub server_url: String,
    pub username: String,
    pub enabled: bool,
    pub updated_at: i64,
    pub payload_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetaContactDto {
    pub id: String,
    pub payload_json: String,
}

pub struct StoreInner {
    data_dir: PathBuf,
    conn: Connection,
    meta: KeystoreMeta,
    master_key: Option<Zeroizing<[u8; 32]>>,
    keyring_available: bool,
    auto_unlock_error: Option<String>,
    use_os_keyring: bool,
}

pub struct StoreState(pub Arc<Mutex<Option<StoreInner>>>);

impl Default for StoreState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(None)))
    }
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn chmod_0600(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o600);
            let _ = fs::set_permissions(path, perms);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| format!("Failed creating data dir: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o700);
            let _ = fs::set_permissions(path, perms);
        }
    }
    Ok(())
}

fn create_file_0600_if_missing(path: &Path) -> Result<(), String> {
    let mut opts = fs::OpenOptions::new();
    opts.create(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let _file = opts
        .open(path)
        .map_err(|e| format!("Failed creating private file {}: {e}", path.display()))?;
    chmod_0600(path);
    Ok(())
}

fn write_file_atomic_0600(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let mut opts = fs::OpenOptions::new();
    opts.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&tmp)
        .map_err(|e| format!("Failed creating temp meta file: {e}"))?;
    f.write_all(bytes)
        .map_err(|e| format!("Failed writing temp meta file: {e}"))?;
    f.sync_all()
        .map_err(|e| format!("Failed syncing temp meta file: {e}"))?;
    drop(f);
    chmod_0600(&tmp);
    fs::rename(&tmp, path).map_err(|e| format!("Failed replacing keystore meta: {e}"))?;
    chmod_0600(path);
    Ok(())
}

fn harden_wal_perms(data_dir: &Path) {
    for suffix in [DB_FILENAME, "pager.db-wal", "pager.db-shm"] {
        let p = data_dir.join(suffix);
        if p.exists() {
            chmod_0600(&p);
        }
    }
}

fn seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let nonce = random_bytes_vec(AES256GCM_NONCE_LEN)?;
    let ct = aead_encrypt(key, &nonce, plaintext, aad)?;
    let mut out = Vec::with_capacity(nonce.len() + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn open_sealed(key: &[u8; 32], aad: &[u8], blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    if blob.len() < AES256GCM_NONCE_LEN + 16 {
        return Err("Encrypted keystore blob truncated".into());
    }
    Ok(Zeroizing::new(aead_decrypt(
        key,
        &blob[..AES256GCM_NONCE_LEN],
        &blob[AES256GCM_NONCE_LEN..],
        aad,
    )?))
}

fn derive_local_kek(
    passphrase: &str,
    salt: &[u8],
    mem_kib: u32,
    time_cost: u32,
    parallelism: u32,
) -> Result<Zeroizing<[u8; 32]>, String> {
    if passphrase.is_empty() {
        return Err("Passphrase cannot be empty".into());
    }
    let params = Params::new(mem_kib, time_cost, parallelism, Some(32))
        .map_err(|e| format!("Argon2id params error: {e}"))?;
    let a2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    a2.hash_password_into(passphrase.as_bytes(), salt, out.as_mut())
        .map_err(|e| format!("Argon2id derive failed: {e}"))?;
    Ok(out)
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS accounts (
            account_key TEXT PRIMARY KEY,
            server_url TEXT NOT NULL,
            username TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL,
            ciphertext BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tofu_pins (
            pin_key TEXT PRIMARY KEY,
            ciphertext BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta_contacts (
            id TEXT PRIMARY KEY,
            ciphertext BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS preferences (
            pref_key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cached_messages (
            account_key TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            ciphertext BLOB NOT NULL,
            PRIMARY KEY (account_key, channel_id, message_id)
        );
        CREATE INDEX IF NOT EXISTS idx_cached_msg_conv_time
            ON cached_messages (account_key, channel_id, created_at DESC);
        ",
    )
    .map_err(|e| format!("SQLite schema init failed: {e}"))
}

fn probe_keyring_read() -> Result<Option<Zeroizing<[u8; 32]>>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring unavailable: {e}"))?;
    match entry.get_password() {
        Ok(hex_str) => {
            let bytes = Zeroizing::new(
                hex::decode(hex_str.trim())
                    .map_err(|e| format!("Corrupt keyring master key: {e}"))?,
            );
            if bytes.len() != 32 {
                return Err("Keyring master key length mismatch".into());
            }
            let mut key = Zeroizing::new([0u8; 32]);
            key.copy_from_slice(&bytes);
            Ok(Some(key))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Keyring read failed: {e}")),
    }
}

fn keyring_write(key: &[u8; 32]) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("Keyring unavailable: {e}"))?;
    let encoded = Zeroizing::new(hex::encode(key));
    entry
        .set_password(&encoded)
        .map_err(|e| format!("Keyring write failed: {e}"))
}

fn keyring_delete() {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        let _ = entry.delete_credential();
    }
}

fn build_aad(prefix: &[u8], parts: &[&str]) -> Vec<u8> {
    let mut out = Vec::from(prefix);
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(b'|');
        }
        out.extend_from_slice(p.as_bytes());
    }
    out
}

impl StoreInner {
    pub fn open(data_dir: PathBuf, use_os_keyring: bool) -> Result<Self, String> {
        ensure_private_dir(&data_dir)?;
        let db_path = data_dir.join(DB_FILENAME);
        create_file_0600_if_missing(&db_path)?;
        let conn = Connection::open(&db_path).map_err(|e| format!("SQLite open failed: {e}"))?;
        init_schema(&conn)?;
        harden_wal_perms(&data_dir);

        let meta_path = data_dir.join(META_FILENAME);
        let meta_exists = meta_path.is_file();
        let meta: KeystoreMeta = if meta_exists {
            let raw = fs::read_to_string(&meta_path)
                .map_err(|e| format!("Failed reading keystore meta: {e}"))?;
            serde_json::from_str(&raw).map_err(|e| format!("Invalid keystore meta: {e}"))?
        } else {
            KeystoreMeta::default()
        };

        let mut keyring_available = false;
        let mut master_key: Option<Zeroizing<[u8; 32]>> = None;
        let mut auto_unlock_error: Option<String> = None;

        if use_os_keyring {
            match probe_keyring_read() {
                Ok(maybe_key) => {
                    keyring_available = true;
                    if meta.mode == UnlockMode::OsKeyring {
                        if let Some(k) = maybe_key {
                            master_key = Some(k);
                        } else if !meta_exists {
                            // First launch with healthy OS keyring: initialize transparently.
                            let raw = Zeroizing::new(random_bytes_vec(32)?);
                            let mut fresh = Zeroizing::new([0u8; 32]);
                            fresh.copy_from_slice(&raw);
                            if let Err(err) = keyring_write(&fresh) {
                                keyring_available = false;
                                auto_unlock_error = Some(err);
                            } else {
                                master_key = Some(fresh);
                                let s = Self {
                                    data_dir,
                                    conn,
                                    meta,
                                    master_key,
                                    keyring_available,
                                    auto_unlock_error,
                                    use_os_keyring,
                                };
                                s.save_meta()?;
                                return Ok(s);
                            }
                        } else {
                            auto_unlock_error = Some(
                                "OS keyring entry missing. Set up a master passphrase or re-initialize."
                                    .into(),
                            );
                        }
                    }
                }
                Err(err) => {
                    keyring_available = false;
                    if meta.mode == UnlockMode::OsKeyring {
                        auto_unlock_error = Some(err);
                    }
                }
            }
        }

        Ok(Self {
            data_dir,
            conn,
            meta,
            master_key,
            keyring_available,
            auto_unlock_error,
            use_os_keyring,
        })
    }

    fn save_meta(&self) -> Result<(), String> {
        let meta_path = self.data_dir.join(META_FILENAME);
        let raw = serde_json::to_string_pretty(&self.meta)
            .map_err(|e| format!("Failed serializing keystore meta: {e}"))?;
        write_file_atomic_0600(&meta_path, raw.as_bytes())
    }

    fn require_key(&self) -> Result<&[u8; 32], String> {
        self.master_key
            .as_deref()
            .ok_or_else(|| "Keystore is locked".to_string())
    }

    pub fn is_initialized(&self) -> bool {
        self.data_dir.join(META_FILENAME).is_file()
    }

    pub fn account_count(&self) -> usize {
        self.conn
            .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as usize
    }

    pub fn status(&self) -> KeystoreStatusDto {
        KeystoreStatusDto {
            initialized: self.is_initialized(),
            unlocked: self.master_key.is_some(),
            mode: self.meta.mode.clone(),
            keyring_available: self.keyring_available,
            auto_unlock_error: self.auto_unlock_error.clone(),
            account_count: self.account_count(),
        }
    }

    #[allow(dead_code)]
    pub fn setup_passphrase(&mut self, passphrase: &str) -> Result<KeystoreStatusDto, String> {
        if passphrase.chars().count() < 8 {
            return Err("Master passphrase must be at least 8 characters".into());
        }
        let salt = random_bytes_vec(16)?;
        let kek = derive_local_kek(
            passphrase,
            &salt,
            LOCAL_ARGON2_MEM_KIB,
            LOCAL_ARGON2_TIME,
            LOCAL_ARGON2_PAR,
        )?;
        let raw_mk = Zeroizing::new(random_bytes_vec(32)?);
        let mut mk = Zeroizing::new([0u8; 32]);
        mk.copy_from_slice(&raw_mk);
        let wrapped = seal(&kek, AAD_KEY_WRAP, mk.as_ref())?;
        self.meta = KeystoreMeta {
            version: 1,
            mode: UnlockMode::MasterPassphrase,
            kdf_salt_b64: Some(B64.encode(&salt)),
            kdf_memory_kib: LOCAL_ARGON2_MEM_KIB,
            kdf_time_cost: LOCAL_ARGON2_TIME,
            kdf_parallelism: LOCAL_ARGON2_PAR,
            wrapped_master_key_b64: Some(B64.encode(&wrapped)),
        };
        self.save_meta()?;
        self.master_key = Some(mk);
        self.auto_unlock_error = None;
        Ok(self.status())
    }

    #[allow(dead_code)]
    pub fn unlock_passphrase(&mut self, passphrase: &str) -> Result<KeystoreStatusDto, String> {
        if self.meta.mode != UnlockMode::MasterPassphrase {
            return Err("Keystore is not in master_passphrase mode".into());
        }
        let salt_b64 = self
            .meta
            .kdf_salt_b64
            .as_deref()
            .ok_or("Missing keystore salt")?;
        let wrapped_b64 = self
            .meta
            .wrapped_master_key_b64
            .as_deref()
            .ok_or("Missing wrapped master key")?;
        let salt = B64.decode(salt_b64).map_err(|_| "Corrupt salt")?;
        let wrapped = B64
            .decode(wrapped_b64)
            .map_err(|_| "Corrupt wrapped master key")?;
        let kek = derive_local_kek(
            passphrase,
            &salt,
            self.meta.kdf_memory_kib,
            self.meta.kdf_time_cost,
            self.meta.kdf_parallelism,
        )?;
        let plain = open_sealed(&kek, AAD_KEY_WRAP, &wrapped)
            .map_err(|_| "Invalid master passphrase".to_string())?;
        if plain.len() != 32 {
            return Err("Unwrapped master key length mismatch".into());
        }
        let mut mk = Zeroizing::new([0u8; 32]);
        mk.copy_from_slice(&plain);
        self.master_key = Some(mk);
        self.auto_unlock_error = None;
        Ok(self.status())
    }

    #[allow(dead_code)]
    pub fn switch_to_passphrase(&mut self, passphrase: &str) -> Result<KeystoreStatusDto, String> {
        if passphrase.chars().count() < 8 {
            return Err("Master passphrase must be at least 8 characters".into());
        }
        let mk_copy = Zeroizing::new(*self.require_key()?);
        let salt = random_bytes_vec(16)?;
        let kek = derive_local_kek(
            passphrase,
            &salt,
            LOCAL_ARGON2_MEM_KIB,
            LOCAL_ARGON2_TIME,
            LOCAL_ARGON2_PAR,
        )?;
        let wrapped = seal(&kek, AAD_KEY_WRAP, mk_copy.as_ref())?;
        self.meta = KeystoreMeta {
            version: 1,
            mode: UnlockMode::MasterPassphrase,
            kdf_salt_b64: Some(B64.encode(&salt)),
            kdf_memory_kib: LOCAL_ARGON2_MEM_KIB,
            kdf_time_cost: LOCAL_ARGON2_TIME,
            kdf_parallelism: LOCAL_ARGON2_PAR,
            wrapped_master_key_b64: Some(B64.encode(&wrapped)),
        };
        self.save_meta()?;
        if self.use_os_keyring {
            keyring_delete();
        }
        self.master_key = Some(mk_copy);
        Ok(self.status())
    }

    pub fn switch_to_os_keyring(&mut self) -> Result<KeystoreStatusDto, String> {
        if !self.use_os_keyring || !self.keyring_available {
            return Err("OS keyring is unavailable on this system".into());
        }
        let mk_copy = Zeroizing::new(*self.require_key()?);
        keyring_write(&mk_copy)?;
        self.meta = KeystoreMeta::default();
        self.save_meta()?;
        Ok(self.status())
    }

    pub fn lock(&mut self) -> KeystoreStatusDto {
        self.master_key = None;
        self.status()
    }

    pub fn upsert_account(
        &self,
        account_key: &str,
        server_url: &str,
        username: &str,
        enabled: bool,
        payload_json: &str,
    ) -> Result<(), String> {
        let key = self.require_key()?;
        let aad = build_aad(AAD_ACCOUNT_PREFIX, &[account_key]);
        let ct = seal(key, &aad, payload_json.as_bytes())?;
        self.conn
            .execute(
                "INSERT INTO accounts (account_key, server_url, username, enabled, updated_at, ciphertext)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(account_key) DO UPDATE SET
                   server_url=excluded.server_url,
                   username=excluded.username,
                   enabled=excluded.enabled,
                   updated_at=excluded.updated_at,
                   ciphertext=excluded.ciphertext",
                params![account_key, server_url, username, enabled as i64, unix_now(), ct],
            )
            .map_err(|e| format!("Failed saving account: {e}"))?;
        Ok(())
    }

    pub fn list_accounts(&self) -> Result<Vec<AccountSummaryDto>, String> {
        let key = self.require_key()?;
        let mut stmt = self
            .conn
            .prepare("SELECT account_key, server_url, username, enabled, updated_at, ciphertext FROM accounts ORDER BY server_url, username")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            let (account_key, server_url, username, enabled, updated_at, ct) =
                item.map_err(|e| e.to_string())?;
            let aad = build_aad(AAD_ACCOUNT_PREFIX, &[&account_key]);
            let pt = open_sealed(key, &aad, &ct)?;
            let payload_json = String::from_utf8(pt.to_vec()).map_err(|e| e.to_string())?;
            out.push(AccountSummaryDto {
                account_key,
                server_url,
                username,
                enabled,
                updated_at,
                payload_json,
            });
        }
        Ok(out)
    }

    pub fn delete_account(&self, account_key: &str) -> Result<(), String> {
        let _ = self.require_key()?;
        self.conn
            .execute("DELETE FROM accounts WHERE account_key = ?1", params![account_key])
            .map_err(|e| e.to_string())?;
        self.conn
            .execute("DELETE FROM cached_messages WHERE account_key = ?1", params![account_key])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_pin(&self, pin_key: &str) -> Result<Option<String>, String> {
        let key = self.require_key()?;
        let row: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT ciphertext FROM tofu_pins WHERE pin_key = ?1",
                params![pin_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match row {
            Some(ct) => {
                let aad = build_aad(AAD_PIN_PREFIX, &[pin_key]);
                let pt = open_sealed(key, &aad, &ct)?;
                Ok(Some(String::from_utf8(pt.to_vec()).map_err(|e| e.to_string())?))
            }
            None => Ok(None),
        }
    }

    pub fn set_pin(&self, pin_key: &str, fingerprint: &str) -> Result<(), String> {
        let key = self.require_key()?;
        let aad = build_aad(AAD_PIN_PREFIX, &[pin_key]);
        let ct = seal(key, &aad, fingerprint.as_bytes())?;
        self.conn
            .execute(
                "INSERT INTO tofu_pins (pin_key, ciphertext) VALUES (?1, ?2)
                 ON CONFLICT(pin_key) DO UPDATE SET ciphertext=excluded.ciphertext",
                params![pin_key, ct],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_pins(&self) -> Result<HashMap<String, String>, String> {
        let key = self.require_key()?;
        let mut stmt = self
            .conn
            .prepare("SELECT pin_key, ciphertext FROM tofu_pins")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for item in rows {
            let (pk, ct) = item.map_err(|e| e.to_string())?;
            let aad = build_aad(AAD_PIN_PREFIX, &[&pk]);
            let pt = open_sealed(key, &aad, &ct)?;
            map.insert(pk, String::from_utf8(pt.to_vec()).map_err(|e| e.to_string())?);
        }
        Ok(map)
    }

    pub fn upsert_meta_contact(&self, id: &str, payload_json: &str) -> Result<(), String> {
        let key = self.require_key()?;
        let aad = build_aad(AAD_META_PREFIX, &[id]);
        let ct = seal(key, &aad, payload_json.as_bytes())?;
        self.conn
            .execute(
                "INSERT INTO meta_contacts (id, ciphertext) VALUES (?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET ciphertext=excluded.ciphertext",
                params![id, ct],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_meta_contacts(&self) -> Result<Vec<MetaContactDto>, String> {
        let key = self.require_key()?;
        let mut stmt = self
            .conn
            .prepare("SELECT id, ciphertext FROM meta_contacts")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            let (id, ct) = item.map_err(|e| e.to_string())?;
            let aad = build_aad(AAD_META_PREFIX, &[&id]);
            let pt = open_sealed(key, &aad, &ct)?;
            out.push(MetaContactDto {
                id,
                payload_json: String::from_utf8(pt.to_vec()).map_err(|e| e.to_string())?,
            });
        }
        Ok(out)
    }

    pub fn delete_meta_contact(&self, id: &str) -> Result<(), String> {
        let _ = self.require_key()?;
        self.conn
            .execute("DELETE FROM meta_contacts WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_preference(&self, pref_key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row(
                "SELECT value_json FROM preferences WHERE pref_key = ?1",
                params![pref_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn set_preference(&self, pref_key: &str, value_json: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO preferences (pref_key, value_json) VALUES (?1, ?2)
                 ON CONFLICT(pref_key) DO UPDATE SET value_json=excluded.value_json",
                params![pref_key, value_json],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn upsert_messages(&self, msgs: &[CachedMessageDto], max_per_conv: Option<i64>) -> Result<(), String> {
        let key = self.require_key()?;
        let cap = max_per_conv.unwrap_or(DEFAULT_MAX_MESSAGES_PER_CONV).clamp(50, 2000);
        let tx = self.conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let mut touched: Vec<(String, String)> = Vec::new();
        for m in msgs {
            let aad = build_aad(AAD_MSG_PREFIX, &[&m.account_key, &m.channel_id, &m.message_id]);
            let raw = serde_json::to_vec(m).map_err(|e| e.to_string())?;
            let ct = seal(key, &aad, &raw)?;
            tx.execute(
                "INSERT INTO cached_messages (account_key, channel_id, message_id, created_at, ciphertext)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(account_key, channel_id, message_id) DO UPDATE SET
                   created_at=excluded.created_at,
                   ciphertext=excluded.ciphertext",
                params![m.account_key, m.channel_id, m.message_id, m.created_at, ct],
            )
            .map_err(|e| e.to_string())?;
            let pair = (m.account_key.clone(), m.channel_id.clone());
            if !touched.contains(&pair) {
                touched.push(pair);
            }
        }
        for (ak, cid) in touched {
            tx.execute(
                "DELETE FROM cached_messages
                 WHERE account_key = ?1 AND channel_id = ?2
                   AND message_id NOT IN (
                     SELECT message_id FROM cached_messages
                     WHERE account_key = ?1 AND channel_id = ?2
                     ORDER BY created_at DESC, message_id DESC
                     LIMIT ?3
                   )",
                params![ak, cid, cap],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        harden_wal_perms(&self.data_dir);
        Ok(())
    }

    pub fn list_messages(
        &self,
        account_key: &str,
        channel_id: &str,
        limit: i64,
    ) -> Result<Vec<CachedMessageDto>, String> {
        let key = self.require_key()?;
        let cap = limit.clamp(1, DEFAULT_MAX_MESSAGES_PER_CONV);
        let mut stmt = self
            .conn
            .prepare(
                "SELECT message_id, ciphertext FROM cached_messages
                 WHERE account_key = ?1 AND channel_id = ?2
                 ORDER BY created_at DESC, message_id DESC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![account_key, channel_id, cap], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            let (mid, ct) = item.map_err(|e| e.to_string())?;
            let aad = build_aad(AAD_MSG_PREFIX, &[account_key, channel_id, &mid]);
            let pt = open_sealed(key, &aad, &ct)?;
            let dto: CachedMessageDto = serde_json::from_slice(&pt).map_err(|e| e.to_string())?;
            out.push(dto);
        }
        out.reverse(); // chronological order for UI display
        Ok(out)
    }

    pub fn delete_cached_message(
        &self,
        account_key: &str,
        channel_id: &str,
        message_id: &str,
    ) -> Result<(), String> {
        let _ = self.require_key()?;
        self.conn
            .execute(
                "DELETE FROM cached_messages WHERE account_key = ?1 AND channel_id = ?2 AND message_id = ?3",
                params![account_key, channel_id, message_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn search_messages(&self, query: &str, limit: usize) -> Result<Vec<SearchHitDto>, String> {
        let key = self.require_key()?;
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let max_hits = limit.clamp(1, 200);
        let mut stmt = self
            .conn
            .prepare(
                "SELECT account_key, channel_id, message_id, ciphertext
                 FROM cached_messages
                 ORDER BY created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Vec<u8>>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut hits = Vec::new();
        for item in rows {
            if hits.len() >= max_hits {
                break;
            }
            let (ak, cid, mid, ct) = item.map_err(|e| e.to_string())?;
            let aad = build_aad(AAD_MSG_PREFIX, &[&ak, &cid, &mid]);
            if let Ok(pt) = open_sealed(key, &aad, &ct) {
                if let Ok(m) = serde_json::from_slice::<CachedMessageDto>(&pt) {
                    if m.search_text.to_lowercase().contains(&needle)
                        || m.author_name.to_lowercase().contains(&needle)
                    {
                        let snippet: String = m.search_text.chars().take(120).collect();
                        hits.push(SearchHitDto {
                            account_key: m.account_key,
                            channel_id: m.channel_id,
                            message_id: m.message_id,
                            author_name: m.author_name,
                            created_at: m.created_at,
                            snippet,
                        });
                    }
                }
            }
        }
        Ok(hits)
    }
}

pub fn init_store_for_app(app: &AppHandle, state: &StoreState) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed resolving app_data_dir: {e}"))?;
    let inner = StoreInner::open(dir, true)?;
    *state.0.lock().map_err(|_| "Store lock poisoned")? = Some(inner);
    Ok(())
}

fn with_store_arc<T, F>(store_arc: &Arc<Mutex<Option<StoreInner>>>, f: F) -> Result<T, String>
where
    F: FnOnce(&mut StoreInner) -> Result<T, String>,
{
    let mut guard = store_arc.lock().map_err(|_| "Store lock poisoned")?;
    let inner = guard
        .as_mut()
        .ok_or_else(|| "Store not initialized".to_string())?;
    f(inner)
}

fn with_store<T, F>(state: &State<'_, StoreState>, f: F) -> Result<T, String>
where
    F: FnOnce(&mut StoreInner) -> Result<T, String>,
{
    with_store_arc(&state.0, f)
}

#[tauri::command]
pub fn store_status(state: State<'_, StoreState>) -> Result<KeystoreStatusDto, String> {
    with_store(&state, |s| Ok(s.status()))
}

#[tauri::command]
pub async fn store_setup_passphrase(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    passphrase: String,
) -> Result<KeystoreStatusDto, String> {
    crate::require_main_window(&window)?;
    let pass = Zeroizing::new(passphrase);
    if pass.chars().count() < 8 {
        return Err("Master passphrase must be at least 8 characters".into());
    }
    // Derive Argon2id KEK outside the store mutex so read-only queries are never blocked.
    let (meta, mk) = tokio::task::spawn_blocking(move || -> Result<(KeystoreMeta, Zeroizing<[u8; 32]>), String> {
        let salt = random_bytes_vec(16)?;
        let kek = derive_local_kek(
            &pass,
            &salt,
            LOCAL_ARGON2_MEM_KIB,
            LOCAL_ARGON2_TIME,
            LOCAL_ARGON2_PAR,
        )?;
        let raw_mk = Zeroizing::new(random_bytes_vec(32)?);
        let mut mk = Zeroizing::new([0u8; 32]);
        mk.copy_from_slice(&raw_mk);
        let wrapped = seal(&kek, AAD_KEY_WRAP, mk.as_ref())?;
        Ok((
            KeystoreMeta {
                version: 1,
                mode: UnlockMode::MasterPassphrase,
                kdf_salt_b64: Some(B64.encode(&salt)),
                kdf_memory_kib: LOCAL_ARGON2_MEM_KIB,
                kdf_time_cost: LOCAL_ARGON2_TIME,
                kdf_parallelism: LOCAL_ARGON2_PAR,
                wrapped_master_key_b64: Some(B64.encode(&wrapped)),
            },
            mk,
        ))
    })
    .await
    .map_err(|e| format!("Keystore setup task failed: {e}"))??;

    with_store(&state, |s| {
        s.meta = meta;
        s.save_meta()?;
        s.master_key = Some(mk);
        s.auto_unlock_error = None;
        Ok(s.status())
    })
}

#[tauri::command]
pub async fn store_unlock_passphrase(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    passphrase: String,
) -> Result<KeystoreStatusDto, String> {
    crate::require_main_window(&window)?;
    let pass = Zeroizing::new(passphrase);
    let meta_snapshot = with_store(&state, |s| {
        if s.meta.mode != UnlockMode::MasterPassphrase {
            return Err("Keystore is not in master_passphrase mode".into());
        }
        Ok(s.meta.clone())
    })?;

    // Derive Argon2id KEK & unwrap outside the store mutex.
    let mk = tokio::task::spawn_blocking(move || -> Result<Zeroizing<[u8; 32]>, String> {
        let salt_b64 = meta_snapshot.kdf_salt_b64.as_deref().ok_or("Missing keystore salt")?;
        let wrapped_b64 = meta_snapshot
            .wrapped_master_key_b64
            .as_deref()
            .ok_or("Missing wrapped master key")?;
        let salt = B64.decode(salt_b64).map_err(|_| "Corrupt salt")?;
        let wrapped = B64.decode(wrapped_b64).map_err(|_| "Corrupt wrapped master key")?;
        let kek = derive_local_kek(
            &pass,
            &salt,
            meta_snapshot.kdf_memory_kib,
            meta_snapshot.kdf_time_cost,
            meta_snapshot.kdf_parallelism,
        )?;
        let plain = open_sealed(&kek, AAD_KEY_WRAP, &wrapped)
            .map_err(|_| "Invalid master passphrase".to_string())?;
        if plain.len() != 32 {
            return Err("Unwrapped master key length mismatch".into());
        }
        let mut mk = Zeroizing::new([0u8; 32]);
        mk.copy_from_slice(&plain);
        Ok(mk)
    })
    .await
    .map_err(|e| format!("Keystore unlock task failed: {e}"))??;

    with_store(&state, |s| {
        s.master_key = Some(mk);
        s.auto_unlock_error = None;
        Ok(s.status())
    })
}

#[tauri::command]
pub async fn store_switch_to_passphrase(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    passphrase: String,
) -> Result<KeystoreStatusDto, String> {
    crate::require_main_window(&window)?;
    let pass = Zeroizing::new(passphrase);
    if pass.chars().count() < 8 {
        return Err("Master passphrase must be at least 8 characters".into());
    }
    let mk_copy = with_store(&state, |s| Ok(Zeroizing::new(*s.require_key()?)))?;

    let (meta, mk_back) = tokio::task::spawn_blocking(move || -> Result<(KeystoreMeta, Zeroizing<[u8; 32]>), String> {
        let salt = random_bytes_vec(16)?;
        let kek = derive_local_kek(
            &pass,
            &salt,
            LOCAL_ARGON2_MEM_KIB,
            LOCAL_ARGON2_TIME,
            LOCAL_ARGON2_PAR,
        )?;
        let wrapped = seal(&kek, AAD_KEY_WRAP, mk_copy.as_ref())?;
        Ok((
            KeystoreMeta {
                version: 1,
                mode: UnlockMode::MasterPassphrase,
                kdf_salt_b64: Some(B64.encode(&salt)),
                kdf_memory_kib: LOCAL_ARGON2_MEM_KIB,
                kdf_time_cost: LOCAL_ARGON2_TIME,
                kdf_parallelism: LOCAL_ARGON2_PAR,
                wrapped_master_key_b64: Some(B64.encode(&wrapped)),
            },
            mk_copy,
        ))
    })
    .await
    .map_err(|e| format!("Keystore rewrap task failed: {e}"))??;

    with_store(&state, |s| {
        s.meta = meta;
        s.save_meta()?;
        if s.use_os_keyring {
            keyring_delete();
        }
        s.master_key = Some(mk_back);
        Ok(s.status())
    })
}

#[tauri::command]
pub fn store_switch_to_os_keyring(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
) -> Result<KeystoreStatusDto, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.switch_to_os_keyring())
}

#[tauri::command]
pub fn store_lock(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
) -> Result<KeystoreStatusDto, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| Ok(s.lock()))
}

#[tauri::command]
pub fn store_upsert_account(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    account_key: String,
    server_url: String,
    username: String,
    enabled: bool,
    payload_json: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| {
        s.upsert_account(&account_key, &server_url, &username, enabled, &payload_json)
    })
}

#[tauri::command]
pub fn store_list_accounts(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
) -> Result<Vec<AccountSummaryDto>, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.list_accounts())
}

#[tauri::command]
pub fn store_delete_account(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    account_key: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.delete_account(&account_key))
}

#[tauri::command]
pub fn store_get_pin(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    pin_key: String,
) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.get_pin(&pin_key))
}

#[tauri::command]
pub fn store_set_pin(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    pin_key: String,
    fingerprint: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.set_pin(&pin_key, &fingerprint))
}

#[tauri::command]
pub fn store_list_pins(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
) -> Result<HashMap<String, String>, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.list_pins())
}

#[tauri::command]
pub fn store_upsert_meta_contact(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    id: String,
    payload_json: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.upsert_meta_contact(&id, &payload_json))
}

#[tauri::command]
pub fn store_list_meta_contacts(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
) -> Result<Vec<MetaContactDto>, String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.list_meta_contacts())
}

#[tauri::command]
pub fn store_delete_meta_contact(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    id: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.delete_meta_contact(&id))
}

#[tauri::command]
pub fn store_get_preference(
    state: State<'_, StoreState>,
    pref_key: String,
) -> Result<Option<String>, String> {
    with_store(&state, |s| s.get_preference(&pref_key))
}

#[tauri::command]
pub fn store_set_preference(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    pref_key: String,
    value_json: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.set_preference(&pref_key, &value_json))
}

#[tauri::command]
pub async fn store_upsert_messages(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    messages: Vec<CachedMessageDto>,
    max_per_conv: Option<i64>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let store_arc = Arc::clone(&state.0);
    tokio::task::spawn_blocking(move || with_store_arc(&store_arc, |s| s.upsert_messages(&messages, max_per_conv)))
        .await
        .map_err(|e| format!("Store upsert task failed: {e}"))?
}

#[tauri::command]
pub async fn store_list_messages(
    state: State<'_, StoreState>,
    account_key: String,
    channel_id: String,
    limit: i64,
) -> Result<Vec<CachedMessageDto>, String> {
    let store_arc = Arc::clone(&state.0);
    tokio::task::spawn_blocking(move || with_store_arc(&store_arc, |s| s.list_messages(&account_key, &channel_id, limit)))
        .await
        .map_err(|e| format!("Store list task failed: {e}"))?
}

#[tauri::command]
pub fn store_delete_cached_message(
    window: tauri::WebviewWindow,
    state: State<'_, StoreState>,
    account_key: String,
    channel_id: String,
    message_id: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    with_store(&state, |s| s.delete_cached_message(&account_key, &channel_id, &message_id))
}

#[tauri::command]
pub async fn store_search_messages(
    state: State<'_, StoreState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHitDto>, String> {
    let store_arc = Arc::clone(&state.0);
    tokio::task::spawn_blocking(move || with_store_arc(&store_arc, |s| s.search_messages(&query, limit.unwrap_or(50))))
        .await
        .map_err(|e| format!("Store search task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("campfire_pager_store_{name}_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn passphrase_lifecycle_locks_and_fails_closed() {
        let dir = temp_dir("passphrase");
        let mut s = StoreInner::open(dir.clone(), false).unwrap();
        assert!(!s.status().initialized);
        assert!(!s.status().unlocked);
        assert!(s.list_accounts().is_err());

        assert!(s.setup_passphrase("short").is_err());
        let st = s.setup_passphrase("correct horse battery staple").unwrap();
        assert!(st.initialized && st.unlocked && st.mode == UnlockMode::MasterPassphrase);

        s.upsert_account("https://fam.example|alice", "https://fam.example", "alice", true, "{\"secret\":\"pq-key\"}").unwrap();
        s.set_pin("server:https://fam.example", "abc123").unwrap();
        s.upsert_meta_contact("mc1", "{\"name\":\"Dave\",\"members\":[\"a\",\"b\"]}").unwrap();

        let locked = s.lock();
        assert!(!locked.unlocked);
        assert!(s.list_accounts().is_err());

        drop(s);
        let mut s2 = StoreInner::open(dir.clone(), false).unwrap();
        assert!(s2.unlock_passphrase("wrong password").is_err());
        assert!(!s2.status().unlocked);

        let st2 = s2.unlock_passphrase("correct horse battery staple").unwrap();
        assert!(st2.unlocked);
        let accts = s2.list_accounts().unwrap();
        assert_eq!(accts.len(), 1);
        assert_eq!(accts[0].payload_json, "{\"secret\":\"pq-key\"}");
        assert_eq!(s2.get_pin("server:https://fam.example").unwrap().as_deref(), Some("abc123"));
        assert_eq!(s2.list_meta_contacts().unwrap().len(), 1);

        // Close SQLite connection before reading/removing files (required for Windows NTFS file locks & WAL flush).
        drop(s2);

        // Verify raw DB/WAL files do not contain plaintext secret or pin
        let needle = b"pq-key";
        for fname in [DB_FILENAME, "pager.db-wal"] {
            let p = dir.join(fname);
            if p.exists() {
                let raw_bytes = fs::read(&p).unwrap();
                assert!(!raw_bytes.windows(needle.len()).any(|w| w == needle));
            }
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn message_cache_enforces_rolling_500_cap_and_searches() {
        let dir = temp_dir("msgs");
        let mut s = StoreInner::open(dir.clone(), false).unwrap();
        s.setup_passphrase("very-strong-test-pass").unwrap();

        let mut batch = Vec::new();
        for i in 0..520 {
            batch.push(CachedMessageDto {
                account_key: "https://fam.example|alice".into(),
                channel_id: "dm-1".into(),
                message_id: format!("m-{i:04}"),
                author_id: "u1".into(),
                author_name: "Alice".into(),
                epoch: 1,
                created_at: format!("2026-12-27T12:{:02}:{:02}Z", i / 60, i % 60),
                edited_at: None,
                reply_to_id: None,
                message_type: "text".into(),
                body_json: format!("{{\"body\":\"msg {i}\"}}"),
                search_text: if i == 515 { "secret campfire marshmallow recipe".into() } else { format!("hello {i}") },
                verified: true,
            });
        }
        s.upsert_messages(&batch, Some(500)).unwrap();
        let fetched = s.list_messages("https://fam.example|alice", "dm-1", 500).unwrap();
        assert_eq!(fetched.len(), 500);
        assert_eq!(fetched.first().unwrap().message_id, "m-0020");
        assert_eq!(fetched.last().unwrap().message_id, "m-0519");

        let hits = s.search_messages("marshmallow", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message_id, "m-0515");

        drop(s);
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn enforces_private_unix_permissions_on_dir_db_meta_and_wal() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("perms");
        let mut s = StoreInner::open(dir.clone(), false).unwrap();
        s.setup_passphrase("correct horse battery staple").unwrap();
        s.upsert_account("https://fam.example|alice", "https://fam.example", "alice", true, "{}")
            .unwrap();

        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "data_dir must be 0700");

        for fname in [DB_FILENAME, META_FILENAME, "pager.db-wal", "pager.db-shm"] {
            let p = dir.join(fname);
            if p.exists() {
                let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode & 0o077, 0, "{fname} must not be group/world accessible (got {mode:o})");
            }
        }
        drop(s);
        let _ = fs::remove_dir_all(dir);
    }
}
