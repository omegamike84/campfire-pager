import type { PresenceStatus } from "@campfire/sdk/browser";

export type ThemeMode = "system" | "dark" | "light";
export type LayoutMode = "full" | "compact";
export type DoubleClickAction = "open_tab" | "pop_out";
export type UnlockMode = "os_keyring" | "master_passphrase";
export type ConnectionState = "connected" | "connecting" | "reconnecting" | "auth_required" | "offline";
export type DisplayPresence = PresenceStatus | "offline" | "unknown";

export interface PagerPreferences {
  theme_mode: ThemeMode;
  layout_mode: LayoutMode;
  ui_scale: number;
  minimize_to_tray: boolean;
  close_to_tray: boolean;
  launch_at_startup: boolean;
  start_minimized: boolean;
  double_click_action: DoubleClickAction;
  history_sync_limit: number;
  collapse_offline_group: boolean;
  notifications_enabled: boolean;
  hide_notification_previews: boolean;
  notify_dm: boolean;
  notify_mention: boolean;
  notify_friend_request: boolean;
  notify_call: boolean;
  sounds_enabled: boolean;
  sound_buddy_online: boolean;
  sound_buddy_offline: boolean;
  sound_message: boolean;
  sound_ring: boolean;
  sound_volume: number;
  mute_sounds_when_dnd: boolean;
  input_device: string;
  output_device: string;
  video_device: string;
  ptt_keybind?: string;
  mute_keybind?: string;
  unlock_mode: UnlockMode;
  sync_global_presence: boolean;
  global_presence: PresenceStatus;
  auto_lock_tray_minutes?: number;
  prefer_native_audio?: boolean;
}

export const DEFAULT_PREFERENCES: PagerPreferences = {
  theme_mode: "system",
  layout_mode: "full",
  ui_scale: 1.15,
  minimize_to_tray: true,
  close_to_tray: true,
  launch_at_startup: false,
  start_minimized: false,
  double_click_action: "open_tab",
  history_sync_limit: 50,
  collapse_offline_group: false,
  notifications_enabled: true,
  hide_notification_previews: false,
  notify_dm: true,
  notify_mention: true,
  notify_friend_request: true,
  notify_call: true,
  sounds_enabled: true,
  sound_buddy_online: true,
  sound_buddy_offline: false,
  sound_message: true,
  sound_ring: true,
  sound_volume: 0.5,
  mute_sounds_when_dnd: true,
  input_device: "Default",
  output_device: "Default",
  video_device: "Default",
  unlock_mode: "os_keyring",
  sync_global_presence: true,
  global_presence: "online",
  auto_lock_tray_minutes: 0,
  prefer_native_audio: false,
};

export interface KeystoreStatus {
  initialized: boolean;
  unlocked: boolean;
  mode: UnlockMode;
  keyring_available: boolean;
  auto_unlock_error: string | null;
  account_count: number;
}

export interface PersistedAccountPayload {
  user_id: string;
  username: string;
  display_name: string;
  server_url: string;
  server_name: string;
  home_domain: string;
  device_id: string;
  ik_sig_pub_b64: string;
  ik_sig_priv_b64: string;
  dk_kem_pub_b64: string;
  dk_kem_priv_b64: string;
  access_token?: string;
  refresh_token?: string;
  ca_pem?: string | null;
  max_upload_bytes?: number;
  cek_keyring: Record<string, string>;
  dm_ratchet_states?: Record<string, Record<string, any>>;
  treekem_states?: Record<string, Record<string, any>>;
  prekey_state?: Record<string, any>;
  presence_override?: PresenceStatus | null;
  server_sig_fingerprint?: string;
}

export interface MetaContactMember {
  accountKey: string;
  peerUserId: string;
  handle: string;
}

export interface MetaContact {
  id: string;
  displayName: string;
  members: MetaContactMember[];
}

export interface CachedMessage {
  account_key: string;
  channel_id: string;
  message_id: string;
  author_id: string;
  author_name: string;
  epoch: number;
  created_at: string;
  edited_at: string | null;
  reply_to_id: string | null;
  message_type: string;
  body_json: string;
  search_text: string;
  verified: boolean;
}

export interface HistoryPageMeta {
  hasMore: boolean;
  nextBeforeId: string | null;
  nextBeforeCreatedAt: string | null;
  skippedCount: number;
  missingEpochs: number[];
  loadingOlder: boolean;
}

export interface SearchHit {
  account_key: string;
  channel_id: string;
  message_id: string;
  author_name: string;
  created_at: string;
  snippet: string;
}

export interface ConversationRef {
  accountKey: string;
  channelId: string;
  kind: "dm" | "group_dm" | "channel";
  title: string;
  serverName: string;
  channelKind?: string;
  peerUserId?: string;
  peerHandle?: string;
  metaContactId?: string;
  isFederated?: boolean;
}

export interface AttachmentMeta {
  attachment_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  file_key_b64: string;
  nonce_b64: string;
  sha384_hex: string;
  preview_attachment_id?: string | null;
  preview_nonce_b64?: string | null;
  preview_sha384_hex?: string | null;
  pad_v?: number;
  preview_pad_v?: number;
}

export interface MessageBodyData {
  body: string;
  attachments?: AttachmentMeta[];
  p2p_offer?: {
    transfer_id: string;
    filename: string;
    size_bytes: number;
    mime?: string;
  };
}
