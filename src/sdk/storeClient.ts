import { invoke } from "@tauri-apps/api/core";
import type { PinStorage } from "@campfire/sdk/browser";
import type {
  CachedMessage,
  KeystoreStatus,
  MetaContact,
  PagerPreferences,
  PersistedAccountPayload,
  SearchHit,
} from "../types";
import { DEFAULT_PREFERENCES } from "../types";
export { makeAccountKey, normalizeServerUrl } from "./url";

export async function storeStatus(): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_status");
}

export async function storeSetupPassphrase(passphrase: string): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_setup_passphrase", { passphrase });
}

export async function storeUnlockPassphrase(passphrase: string): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_unlock_passphrase", { passphrase });
}

export async function storeSwitchToPassphrase(passphrase: string): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_switch_to_passphrase", { passphrase });
}

export async function storeSwitchToOsKeyring(): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_switch_to_os_keyring");
}

export async function storeLock(): Promise<KeystoreStatus> {
  return invoke<KeystoreStatus>("store_lock");
}

export interface StoredAccountRow {
  accountKey: string;
  serverUrl: string;
  username: string;
  enabled: boolean;
  updatedAt: number;
  payload: PersistedAccountPayload;
}

export async function storeUpsertAccount(
  accountKey: string,
  serverUrl: string,
  username: string,
  enabled: boolean,
  payload: PersistedAccountPayload,
): Promise<void> {
  await invoke("store_upsert_account", {
    accountKey,
    serverUrl,
    username,
    enabled,
    payloadJson: JSON.stringify(payload),
  });
}

export async function storeListAccounts(): Promise<StoredAccountRow[]> {
  const rows = await invoke<
    Array<{
      account_key: string;
      server_url: string;
      username: string;
      enabled: boolean;
      updated_at: number;
      payload_json: string;
    }>
  >("store_list_accounts");
  return rows.map((r) => ({
    accountKey: r.account_key,
    serverUrl: r.server_url,
    username: r.username,
    enabled: r.enabled,
    updatedAt: r.updated_at,
    payload: JSON.parse(r.payload_json) as PersistedAccountPayload,
  }));
}

export async function storeDeleteAccount(accountKey: string): Promise<void> {
  await invoke("store_delete_account", { accountKey });
}

export async function storeListMetaContacts(): Promise<MetaContact[]> {
  const rows = await invoke<Array<{ id: string; payload_json: string }>>("store_list_meta_contacts");
  return rows.map((r) => JSON.parse(r.payload_json) as MetaContact);
}

export async function storeUpsertMetaContact(contact: MetaContact): Promise<void> {
  await invoke("store_upsert_meta_contact", {
    id: contact.id,
    payloadJson: JSON.stringify(contact),
  });
}

export async function storeDeleteMetaContact(id: string): Promise<void> {
  await invoke("store_delete_meta_contact", { id });
}

export async function storeLoadPreferences(): Promise<PagerPreferences> {
  const raw = await invoke<string | null>("store_get_preference", { prefKey: "pager_prefs_v1" });
  if (!raw) return { ...DEFAULT_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as Partial<PagerPreferences>;
    return { ...DEFAULT_PREFERENCES, ...parsed };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export async function storeSavePreferences(prefs: PagerPreferences): Promise<void> {
  await invoke("store_set_preference", {
    prefKey: "pager_prefs_v1",
    valueJson: JSON.stringify(prefs),
  });
}

export async function storeUpsertMessages(messages: CachedMessage[], maxPerConv = 500): Promise<void> {
  if (messages.length === 0) return;
  await invoke("store_upsert_messages", { messages, maxPerConv });
}

export async function storeListMessages(
  accountKey: string,
  channelId: string,
  limit = 500,
): Promise<CachedMessage[]> {
  return invoke<CachedMessage[]>("store_list_messages", { accountKey, channelId, limit });
}

export async function storeDeleteCachedMessage(
  accountKey: string,
  channelId: string,
  messageId: string,
): Promise<void> {
  await invoke("store_delete_cached_message", { accountKey, channelId, messageId });
}

export async function storeSearchMessages(query: string, limit = 50): Promise<SearchHit[]> {
  return invoke<SearchHit[]>("store_search_messages", { query, limit });
}

/**
 * Encrypted SQLite-backed `PinStorage` for `@campfire/sdk`'s `PortableTofuPinStore`.
 * Implements the async `load()` / `save(pins)` contract and only writes changed keys.
 */
export class TauriPinStorage implements PinStorage {
  private lastSaved = new Map<string, string>();

  async load(): Promise<Record<string, string>> {
    const all = await invoke<Record<string, string>>("store_list_pins");
    this.lastSaved.clear();
    for (const [k, v] of Object.entries(all)) {
      this.lastSaved.set(k, v);
    }
    return all;
  }

  async save(pins: Record<string, string>): Promise<void> {
    const writes: Promise<void>[] = [];
    for (const [k, v] of Object.entries(pins)) {
      if (this.lastSaved.get(k) !== v) {
        writes.push(
          invoke<void>("store_set_pin", { pinKey: k, fingerprint: v }).then(() => {
            this.lastSaved.set(k, v);
          }),
        );
      }
    }
    await Promise.all(writes);
  }
}
