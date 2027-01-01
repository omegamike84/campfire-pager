import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import type { DmThread, PresenceStatus, DecryptedMessage } from "@campfire/sdk/browser";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CallOverlay } from "./components/CallOverlay";
import { ChatView } from "./components/ChatView";
import { ConfirmModal } from "./components/ConfirmModal";
import { ContextMenu, type ContextMenuItem } from "./components/ContextMenu";
import { FingerprintModal } from "./components/FingerprintModal";
import { GroupDmModal } from "./components/GroupDmModal";
import { MetaContactModal } from "./components/MetaContactModal";
import { OnboardingModal } from "./components/OnboardingModal";
import { PreferencesModal } from "./components/PreferencesModal";
import { Sidebar } from "./components/Sidebar";
import { UnlockScreen } from "./components/UnlockScreen";
import {
  storeDeleteCachedMessage,
  storeDeleteMetaContact,
  storeListMessages,
  storeListMetaContacts,
  storeLoadPreferences,
  storeLock,
  storeSavePreferences,
  storeStatus,
  storeUpsertMessages,
  storeUpsertMetaContact,
} from "./sdk/storeClient";
import { AccountManager, isHttpStatus, type AccountRuntimeState } from "./services/accountManager";
import { AvatarCache } from "./services/avatarCache";
import { CallManager, type ActiveCallState } from "./services/callManager";
import { EmojiCache } from "./services/emojiCache";
import { AttachmentCache } from "./services/fileTransfer";
import { maybeNotify } from "./services/notifications";
import { P2pTransferManager, type TransferProgress } from "./services/p2pTransfer";
import { playCue } from "./services/sounds";
import { parseChannelCommandsPayload, type SlashCommandItem } from "./utils/slashCommands";
import {
  DEFAULT_PREFERENCES,
  type AttachmentMeta,
  type CachedMessage,
  type ConversationRef,
  type HistoryPageMeta,
  type KeystoreStatus,
  type LayoutMode,
  type MessageBodyData,
  type MetaContact,
  type PagerPreferences,
  type SearchHit,
} from "./types";
import { formatByteSize } from "./utils/filename";
import { applyThemeToDocument } from "./utils/modal";

interface ConfirmDialogState {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel?: () => void;
}

interface KeyWarning {
  id: string;
  accountKey: string;
  userId: string;
  peerName: string;
  detail: string;
}

function isMentioned(body: string, username: string): boolean {
  const lower = body.toLowerCase();
  if (/(^|[\s(])@everyone\b/.test(lower)) return true;
  if (!username) return false;
  const escaped = username.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[\\s(])@${escaped}\\b`).test(lower);
}

export function App() {
  const manager = useMemo(() => new AccountManager(), []);
  const avatarCache = useMemo(() => new AvatarCache(), []);
  const emojiCache = useMemo(() => new EmojiCache(), []);
  const callManager = useMemo(() => new CallManager(), []);
  const attachmentCache = useMemo(() => new AttachmentCache(), []);
  const p2pManager = useMemo(() => new P2pTransferManager(), []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingFileCtxRef = useRef<{ accountKey: string; channelId: string; p2p: boolean } | null>(null);
  const activeConvKeyRef = useRef<string | null>(null);
  const openConvsRef = useRef<ConversationRef[]>([]);
  const popoutConvsRef = useRef<Set<string>>(new Set());
  const attachmentPreviewsRef = useRef<Map<string, string>>(new Map());
  const [activeCall, setActiveCall] = useState<ActiveCallState | null>(null);
  const [incomingCall, setIncomingCall] = useState<{
    accountKey: string;
    dmId: string;
    callId: string;
    callerName: string;
    isVideo: boolean;
  } | null>(null);
  const [transfers, setTransfers] = useState<TransferProgress[]>([]);
  const [keystore, setKeystore] = useState<KeystoreStatus | null>(null);
  const [prefs, setPrefs] = useState<PagerPreferences>(DEFAULT_PREFERENCES);
  const prefsRef = useRef<PagerPreferences>(DEFAULT_PREFERENCES);
  const prefsLoadedRef = useRef(false);
  const lastAppliedLayoutRef = useRef<LayoutMode | null>(null);
  const [accounts, setAccounts] = useState<AccountRuntimeState[]>([]);
  const [metaContacts, setMetaContacts] = useState<MetaContact[]>([]);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);
  const [groupDmModal, setGroupDmModal] = useState<{ open: boolean; existing?: { accountKey: string; dm: DmThread } | null }>({ open: false });
  const [mergeSeed, setMergeSeed] = useState<{ accountKey: string; peerUserId: string; handle: string; displayName: string } | null>(null);
  const [fingerprintTarget, setFingerprintTarget] = useState<{ accountKey: string; peerUserId: string; peerName: string; channelId?: string } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [keyWarnings, setKeyWarnings] = useState<KeyWarning[]>([]);

  const [openConvs, setOpenConvs] = useState<ConversationRef[]>([]);
  const [activeConvKey, setActiveConvKey] = useState<string | null>(null);
  const [messagesByConv, setMessagesByConv] = useState<Map<string, CachedMessage[]>>(new Map());
  const [historyMetaByConv, setHistoryMetaByConv] = useState<Map<string, HistoryPageMeta>>(new Map());
  const historyMetaRef = useRef<Map<string, HistoryPageMeta>>(new Map());
  const [lastReadByConv, setLastReadByConv] = useState<Map<string, string | null>>(new Map());
  const [attachmentPreviews, setAttachmentPreviews] = useState<Map<string, string>>(new Map());
  const [dismissedHistKeys, setDismissedHistKeys] = useState<Set<string>>(new Set());
  const [emojisByAccount, setEmojisByAccount] = useState<Map<string, Map<string, string>>>(new Map());
  const [channelCommands, setChannelCommands] = useState<SlashCommandItem[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  const flashToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4500);
  };

  useEffect(() => {
    activeConvKeyRef.current = activeConvKey;
  }, [activeConvKey]);

  useEffect(() => {
    openConvsRef.current = openConvs;
  }, [openConvs]);

  useEffect(() => {
    attachmentPreviewsRef.current = attachmentPreviews;
  }, [attachmentPreviews]);

  useEffect(() => {
    historyMetaRef.current = historyMetaByConv;
  }, [historyMetaByConv]);

  useEffect(() => {
    prefsRef.current = prefs;
    applyThemeToDocument(prefs);
    void emit("prefs-updated", { theme_mode: prefs.theme_mode, ui_scale: prefs.ui_scale }).catch(() => {});
    void invoke("tray_set_behavior", {
      minimizeToTray: prefs.minimize_to_tray,
      closeToTray: prefs.close_to_tray,
    }).catch(() => {});
    if (prefsLoadedRef.current && lastAppliedLayoutRef.current !== prefs.layout_mode) {
      const prevLayout = lastAppliedLayoutRef.current;
      lastAppliedLayoutRef.current = prefs.layout_mode;
      if (prefs.layout_mode === "compact" || prevLayout === "compact") {
        void invoke("set_main_window_layout_mode", { compact: prefs.layout_mode === "compact" }).catch(() => {});
      }
    }
  }, [prefs]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (prefsRef.current.theme_mode === "system") applyThemeToDocument(prefsRef.current);
    };
    mq?.addEventListener("change", onChange);
    return () => mq?.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!incomingCall) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const acc = manager.getAccount(incomingCall.accountKey);
        if (acc) void acc.client.declineDmCall(incomingCall.dmId, incomingCall.callId).catch(() => {});
        setIncomingCall(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [incomingCall, manager]);

  // Boot probe & keystore status (direct feature detection avoids eager livekit-client import)
  useEffect(() => {
    let alive = true;
    void (async () => {
      const hasRtpScriptTransform = typeof (globalThis as any).RTCRtpScriptTransform === "function";
      const hasCreateEncodedStreams =
        typeof (globalThis as any).RTCRtpSender?.prototype?.createEncodedStreams === "function";
      const livekitE2eeSupported = hasRtpScriptTransform || hasCreateEncodedStreams;
      const hasGetDisplayMedia = Boolean(navigator.mediaDevices?.getDisplayMedia);
      let rssKb = 0;
      try {
        rssKb = await invoke<number>("get_process_rss_kb");
      } catch {
        rssKb = 0;
      }
      try {
        await invoke("report_smoke_check", {
          jsonReport: JSON.stringify({
            hasRtpScriptTransform,
            hasCreateEncodedStreams,
            livekitE2eeSupported,
            hasGetDisplayMedia,
            rssKb,
            userAgent: navigator.userAgent,
          }),
        });
      } catch {
        // outside Tauri
      }

      try {
        const [st, loadedPrefs, osAutostart] = await Promise.all([
          storeStatus(),
          storeLoadPreferences().catch(() => null),
          invoke<boolean>("autostart_is_enabled").catch(() => null),
        ]);
        if (!alive) return;
        if (loadedPrefs) {
          const effectivePrefs =
            typeof osAutostart === "boolean" && osAutostart !== loadedPrefs.launch_at_startup
              ? { ...loadedPrefs, launch_at_startup: osAutostart }
              : loadedPrefs;
          prefsLoadedRef.current = true;
          setPrefs(effectivePrefs);
          if (effectivePrefs.start_minimized) {
            void invoke<boolean>("tray_hide_main").then((hidden) => {
              if (!hidden) {
                void import("@tauri-apps/api/window").then((m) => m.getCurrentWindow().minimize()).catch(() => {});
              }
            }).catch(() => {});
          }
        }
        setKeystore(st);
      } catch (err) {
        if (!alive) return;
        flashToast(`Keystore init error: ${String(err)}`);
      }
    })();

    return () => {
      alive = false;
      void callManager.leaveCall();
      manager.dispose();
      avatarCache.dispose();
      emojiCache.dispose();
      attachmentCache.dispose();
    };
  }, [manager, avatarCache, emojiCache, callManager, attachmentCache]);

  const hydratePreviewsForMessages = (accountKey: string, channelId: string, list: CachedMessage[]) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) return;
    for (const m of list) {
      try {
        const parsed = JSON.parse(m.body_json) as Partial<MessageBodyData>;
        const atts: AttachmentMeta[] = Array.isArray(parsed.attachments) ? parsed.attachments : [];
        for (const att of atts) {
          if (!att.preview_attachment_id) continue;
          if (attachmentCache.getPreviewUrl(att.attachment_id)) continue;
          void attachmentCache.fetchPreview(acc, channelId, att).then((url) => {
            if (!url) return;
            setAttachmentPreviews((prev) => {
              if (prev.get(att.attachment_id) === url) return prev;
              const next = new Map(prev);
              next.set(att.attachment_id, url);
              return next;
            });
            void emit("popout-preview-update", { attachmentId: att.attachment_id, url }).catch(() => {});
          });
        }
      } catch {
        // ignore non-JSON body
      }
    }
  };

  const upsertMessageInMemory = (cached: CachedMessage) => {
    const key = `${cached.account_key}::${cached.channel_id}`;
    setMessagesByConv((prev) => {
      const existing = prev.get(key);
      if (!existing) return prev;
      const idx = existing.findIndex((m) => m.message_id === cached.message_id);
      const nextList = idx >= 0
        ? existing.map((m, i) => (i === idx ? cached : m))
        : [...existing, cached];
      const bounded = nextList.length > 500 ? nextList.slice(nextList.length - 500) : nextList;
      const next = new Map(prev);
      next.set(key, bounded);
      return next;
    });
    hydratePreviewsForMessages(cached.account_key, cached.channel_id, [cached]);
    void emit("popout-message-update", {
      accountKey: cached.account_key,
      channelId: cached.channel_id,
      message: cached,
    }).catch(() => {});
  };

  const removeMessageInMemory = (accountKey: string, channelId: string, messageId: string) => {
    const key = `${accountKey}::${channelId}`;
    setMessagesByConv((prev) => {
      const existing = prev.get(key);
      if (!existing) return prev;
      const next = new Map(prev);
      next.set(key, existing.filter((m) => m.message_id !== messageId));
      return next;
    });
    void emit("popout-message-deleted", { accountKey, channelId, messageId }).catch(() => {});
  };

  const reloadConversationMessages = async (accountKey: string, channelId: string) => {
    const cached = await storeListMessages(accountKey, channelId, 500).catch(() => []);
    setMessagesByConv((prev) => {
      const next = new Map(prev);
      next.set(`${accountKey}::${channelId}`, cached);
      return next;
    });
    void emit("popout-message-update", { accountKey, channelId }).catch(() => {});
    hydratePreviewsForMessages(accountKey, channelId, cached);
  };

  const setConvHistoryMeta = (accountKey: string, channelId: string, meta: HistoryPageMeta) => {
    const key = `${accountKey}::${channelId}`;
    setHistoryMetaByConv((prev) => {
      const next = new Map(prev);
      next.set(key, meta);
      return next;
    });
    const nextRef = new Map(historyMetaRef.current);
    nextRef.set(key, meta);
    historyMetaRef.current = nextRef;
    void emit("popout-history-meta", { accountKey, channelId, meta }).catch(() => {});
  };

  const mapDecryptedMessages = (
    acc: AccountRuntimeState,
    accountKey: string,
    channelId: string,
    remote: DecryptedMessage[],
  ): CachedMessage[] => {
    const dmParticipants = acc.dms.find((d) => d.channel_id === channelId)?.participants ?? [];
    return remote.map((dec) => {
      const bodyStr = typeof dec.envelope.body === "string" ? dec.envelope.body : "";
      const authorName =
        acc.friends.find((f) => f.peer_user_id === dec.author_id)?.display_name ||
        dmParticipants.find((p) => p.id === dec.author_id)?.display_name ||
        (dec.author_id === acc.payload.user_id
          ? acc.payload.display_name || acc.payload.username
          : dec.author_id.slice(0, 8));
      return {
        account_key: accountKey,
        channel_id: channelId,
        message_id: dec.id,
        author_id: dec.author_id,
        author_name: authorName,
        epoch: dec.epoch,
        created_at: dec.created_at ?? new Date().toISOString(),
        edited_at: dec.edited_at ?? null,
        reply_to_id: dec.reply_to_id ?? null,
        message_type: dec.message_type || "text",
        body_json: JSON.stringify(dec.envelope),
        search_text: bodyStr,
        verified: dec.signature_valid,
      };
    });
  };

  const syncRemoteHistory = async (accountKey: string, channelId: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) return;
    await reloadConversationMessages(accountKey, channelId);
    try {
      const limit = Math.max(10, Math.min(100, prefsRef.current.history_sync_limit || 50));
      const keyringBefore = Object.keys(acc.client.exportKeyring()).length;
      if (!acc.client.getLatestChannelCek(channelId)) {
        await acc.client.fetchAndUnwrapEnvelopes(channelId, 1).catch(() => 0);
      }
      const is1to1 = manager.isDirect1to1Dm(accountKey, channelId);
      const page = await acc.client.listMessagesPage(channelId, {
        limit,
        skipUndecryptable: true,
        autoFetchEnvelopes: true,
        allowDeniable1to1: is1to1,
      });
      if (Object.keys(acc.client.exportKeyring()).length > keyringBefore) {
        await manager.persistAccount(accountKey);
      }
      const mapped = mapDecryptedMessages(acc, accountKey, channelId, page.messages);
      await storeUpsertMessages(mapped, 500);
      const dm = acc.dms.find(
        (d) =>
          d.channel_id.toLowerCase() === channelId.trim().toLowerCase() ||
          d.dm_id.toLowerCase() === channelId.trim().toLowerCase(),
      );
      if (dm && !dm.is_group) {
        if (dm.retention_mode === "delete_on_delivery") {
          await manager.ackDmMessagesIfNeeded(
            accountKey,
            channelId,
            mapped.map((m) => m.message_id),
          );
        } else {
          const forcedAckIds = page.messages
            .filter((m) => m.requires_delivery_ack)
            .map((m) => m.id);
          if (forcedAckIds.length > 0) {
            await manager.ackDmMessagesIfNeeded(accountKey, channelId, forcedAckIds, true);
          }
        }
      }
      await reloadConversationMessages(accountKey, channelId);
      setConvHistoryMeta(accountKey, channelId, {
        hasMore: page.has_more,
        nextBeforeId: page.next_before_id,
        nextBeforeCreatedAt: page.next_before_created_at,
        skippedCount: page.skipped.length,
        missingEpochs: page.missing_epochs,
        loadingOlder: false,
      });
      const map = await emojiCache.refreshServerEmojis(accountKey, acc.client, channelId);
      setEmojisByAccount((prev) => {
        const next = new Map(prev);
        next.set(accountKey, map);
        return next;
      });
      void emit("popout-meta", {
        accountKey,
        selfUserId: acc.payload.user_id,
        serverName: acc.payload.server_name,
        customEmojis: Object.fromEntries(map.entries()),
        attachmentPreviews: Object.fromEntries(attachmentPreviewsRef.current.entries()),
      }).catch(() => {});
    } catch (err) {
      if (acc.connection === "connected") {
        console.warn("[CampfirePager] Failed syncing remote history:", channelId, err);
      }
    }
  };

  const loadOlderRemoteHistory = async (accountKey: string, channelId: string) => {
    const acc = manager.getAccount(accountKey);
    const key = `${accountKey}::${channelId}`;
    const cur = historyMetaRef.current.get(key);
    if (!acc || !cur || !cur.hasMore || !cur.nextBeforeId || cur.loadingOlder) return;
    setConvHistoryMeta(accountKey, channelId, { ...cur, loadingOlder: true });
    try {
      const limit = Math.max(10, Math.min(100, prefsRef.current.history_sync_limit || 50));
      const keyringBefore = Object.keys(acc.client.exportKeyring()).length;
      const is1to1 = manager.isDirect1to1Dm(accountKey, channelId);
      const page = await acc.client.listMessagesPage(channelId, {
        limit,
        beforeId: cur.nextBeforeId,
        beforeCreatedAt: cur.nextBeforeCreatedAt ?? undefined,
        skipUndecryptable: true,
        autoFetchEnvelopes: true,
        allowDeniable1to1: is1to1,
      });
      if (Object.keys(acc.client.exportKeyring()).length > keyringBefore) {
        await manager.persistAccount(accountKey);
      }
      const mapped = mapDecryptedMessages(acc, accountKey, channelId, page.messages);
      await storeUpsertMessages(mapped, 500);
      const dm = acc.dms.find(
        (d) =>
          d.channel_id.toLowerCase() === channelId.trim().toLowerCase() ||
          d.dm_id.toLowerCase() === channelId.trim().toLowerCase(),
      );
      if (dm && !dm.is_group) {
        if (dm.retention_mode === "delete_on_delivery") {
          await manager.ackDmMessagesIfNeeded(
            accountKey,
            channelId,
            mapped.map((m) => m.message_id),
          );
        } else {
          const forcedAckIds = page.messages
            .filter((m) => m.requires_delivery_ack)
            .map((m) => m.id);
          if (forcedAckIds.length > 0) {
            await manager.ackDmMessagesIfNeeded(accountKey, channelId, forcedAckIds, true);
          }
        }
      }
      await reloadConversationMessages(accountKey, channelId);
      const mergedEpochs = [...new Set([...cur.missingEpochs, ...page.missing_epochs])].sort(
        (a, b) => a - b,
      );
      setConvHistoryMeta(accountKey, channelId, {
        hasMore: page.has_more,
        nextBeforeId: page.next_before_id,
        nextBeforeCreatedAt: page.next_before_created_at,
        skippedCount: cur.skippedCount + page.skipped.length,
        missingEpochs: mergedEpochs,
        loadingOlder: false,
      });
    } catch (err) {
      console.warn("[CampfirePager] Failed loading older messages:", channelId, err);
      setConvHistoryMeta(accountKey, channelId, { ...cur, loadingOlder: false });
    }
  };

  const sendMessage = async (accountKey: string, channelId: string, body: string, replyToId?: string | null) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    await manager.ensureChannelCek(accountKey, channelId);
    const env = { v: 1, kind: "text" as const, body };
    const deniable = manager.shouldSendDeniableDm(accountKey, channelId);
    let sent: Record<string, any>;
    try {
      sent = await acc.client.sendMessage(channelId, env, {
        replyToId: replyToId ?? undefined,
        deniable,
      });
    } catch (err) {
      if (isHttpStatus(err, 409)) {
        await manager.ensureChannelCek(accountKey, channelId, { forceRefresh: true });
        sent = await acc.client.sendMessage(channelId, env, {
          replyToId: replyToId ?? undefined,
          deniable,
        });
      } else {
        throw err;
      }
    }
    if (manager.hasActiveDmRatchet(accountKey, channelId)) {
      await manager.persistAccount(accountKey);
    }
    const cached: CachedMessage = {
      account_key: accountKey,
      channel_id: channelId,
      message_id: String(sent.id ?? crypto.randomUUID()),
      author_id: acc.payload.user_id,
      author_name: acc.payload.display_name || acc.payload.username,
      epoch: Number(sent.epoch ?? acc.client.getLatestChannelCek(channelId)?.epoch ?? 1),
      created_at: String(sent.created_at ?? new Date().toISOString()),
      edited_at: null,
      reply_to_id: replyToId ?? null,
      message_type: "text",
      body_json: JSON.stringify(env),
      search_text: body,
      verified: !deniable,
    };
    await storeUpsertMessages([cached]);
    upsertMessageInMemory(cached);
    if (!historyMetaRef.current.has(`${accountKey}::${channelId}`)) {
      void syncRemoteHistory(accountKey, channelId);
    }
  };

  const editMessage = async (accountKey: string, channelId: string, messageId: string, body: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    const convKey = `${accountKey}::${channelId}`;
    const inMem = messagesByConv.get(convKey)?.find((m) => m.message_id === messageId);
    const target = inMem
      ? { ...inMem }
      : (await storeListMessages(accountKey, channelId, 500)).find((m) => m.message_id === messageId);
    const epoch = target?.epoch ?? acc.client.getLatestChannelCek(channelId)?.epoch ?? 1;
    // Static-CEK edits must stay signed (no ratchet edit encryption).
    await acc.client.editMessage(channelId, messageId, { v: 1, kind: "text", body }, epoch, {
      deniable: false,
    });
    if (target) {
      target.body_json = JSON.stringify({ v: 1, kind: "text", body });
      target.search_text = body;
      target.edited_at = new Date().toISOString();
      await storeUpsertMessages([target]);
      upsertMessageInMemory(target);
    }
  };

  const deleteMessage = async (accountKey: string, channelId: string, messageId: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    await acc.client.deleteMessage(channelId, messageId);
    await storeDeleteCachedMessage(accountKey, channelId, messageId);
    removeMessageInMemory(accountKey, channelId, messageId);
  };

  // Hydrate accounts & events once unlocked
  useEffect(() => {
    if (!keystore?.unlocked) return;
    const unsubs: Array<() => void> = [];
    unsubs.push(callManager.onChange(setActiveCall));
    unsubs.push(p2pManager.onChange(setTransfers));
    unsubs.push(
      p2pManager.onIncomingOffer((offer) => {
        setConfirmDialog({
          title: "Incoming Direct P2P File",
          message: `${offer.senderName} wants to send you "${offer.filename}" (${formatByteSize(offer.sizeBytes)}) directly over encrypted P2P.`,
          detail: `SHA-384: ${offer.sha384.slice(0, 32)}…`,
          confirmLabel: "Accept & Download",
          cancelLabel: "Decline",
          onConfirm: () => {
            setConfirmDialog(null);
            void p2pManager.acceptOffer(offer.transferId).catch((err) => flashToast(`P2P error: ${String(err)}`));
          },
          onCancel: () => {
            setConfirmDialog(null);
            void p2pManager.declineOffer(offer.transferId);
          },
        });
      }),
    );

    let alive = true;
    void (async () => {
      if (!prefsLoadedRef.current) {
        const [loadedPrefs, osAutostart] = await Promise.all([
          storeLoadPreferences().catch(() => null),
          invoke<boolean>("autostart_is_enabled").catch(() => null),
        ]);
        if (!alive) return;
        if (loadedPrefs) {
          const effectivePrefs =
            typeof osAutostart === "boolean" && osAutostart !== loadedPrefs.launch_at_startup
              ? { ...loadedPrefs, launch_at_startup: osAutostart }
              : loadedPrefs;
          prefsLoadedRef.current = true;
          prefsRef.current = effectivePrefs;
          setPrefs(effectivePrefs);
          if (effectivePrefs.start_minimized) {
            void invoke<boolean>("tray_hide_main").then((hidden) => {
              if (!hidden) {
                void import("@tauri-apps/api/window").then((m) => m.getCurrentWindow().minimize()).catch(() => {});
              }
            }).catch(() => {});
          }
        }
      }
      const mcs = await storeListMetaContacts();
      if (!alive) return;
      setMetaContacts(mcs);
      await manager.initialize(prefsRef.current.global_presence, prefsRef.current.sync_global_presence);
      if (!alive) return;
      setAccounts(manager.getAccounts());
      if (manager.getAccounts().length === 0) {
        setShowOnboarding(true);
      }
    })();

    const off = manager.onEvent((ev) => {
      if (ev.type === "accounts_changed") {
        const latest = manager.getAccounts();
        setAccounts([...latest]);
        // Keep open tab titles synced (e.g. after encrypted Group DM names decrypt).
        setOpenConvs((prev) => {
          let changed = false;
          const next = prev.map((c) => {
            if (c.kind !== "group_dm") return c;
            const acc = latest.find((a) => a.accountKey === c.accountKey);
            const dm = acc?.dms.find((d) => d.channel_id === c.channelId);
            if (dm && dm.peer_display_name && dm.peer_display_name !== c.title) {
              changed = true;
              return { ...c, title: dm.peer_display_name };
            }
            return c;
          });
          return changed ? next : prev;
        });
        void invoke("tray_set_unread_badge", { count: manager.getTotalUnreadCount() }).catch(() => {});
      } else if (ev.type === "session_ready") {
        const acc = manager.getAccount(ev.accountKey);
        const targetIds = new Set<string>();
        for (const c of openConvsRef.current) {
          if (c.accountKey === ev.accountKey) targetIds.add(c.channelId);
        }
        const prefix = `${ev.accountKey}::`;
        for (const pk of popoutConvsRef.current) {
          if (pk.startsWith(prefix)) targetIds.add(pk.slice(prefix.length));
        }
        if (acc) {
          let unreadAdded = 0;
          for (const dm of acc.dms) {
            if (dm.unread_count > 0 && !targetIds.has(dm.channel_id) && unreadAdded < 6) {
              targetIds.add(dm.channel_id);
              unreadAdded += 1;
            }
          }
          for (const [cid, rs] of acc.readStates.entries()) {
            if (rs.unread_count > 0 && !targetIds.has(cid) && unreadAdded < 6) {
              targetIds.add(cid);
              unreadAdded += 1;
            }
          }
        }
        const list = [...targetIds];
        void (async () => {
          for (let i = 0; i < list.length; i += 3) {
            await Promise.all(list.slice(i, i + 3).map((cid) => syncRemoteHistory(ev.accountKey, cid)));
          }
        })();
      } else if (ev.type === "cek_updated") {
        const key = `${ev.accountKey}::${ev.channelId}`;
        const isOpenMain = openConvsRef.current.some((c) => `${c.accountKey}::${c.channelId}` === key);
        if (isOpenMain || popoutConvsRef.current.has(key)) {
          void syncRemoteHistory(ev.accountKey, ev.channelId);
        }
      } else if (ev.type === "presence_change") {
        if (ev.previous === "offline" && ev.next && ev.next !== "offline") {
          playCue(prefsRef.current, "buddy_online");
        } else if (ev.previous && ev.previous !== "offline" && ev.next === "offline") {
          playCue(prefsRef.current, "buddy_offline");
        }
      } else if (ev.type === "friend_request") {
        playCue(prefsRef.current, "message");
        void maybeNotify(prefsRef.current, "friend_request", "Friend Request", `${ev.fromHandle} sent a friend request`);
      } else if (ev.type === "avatar_updated") {
        avatarCache.invalidate(ev.accountKey, ev.userId);
      } else if (ev.type === "emoji_updated") {
        const acc = manager.getAccount(ev.accountKey);
        if (acc) {
          void emojiCache.refreshServerEmojis(ev.accountKey, acc.client).then((map) => {
            setEmojisByAccount((prev) => new Map(prev).set(ev.accountKey, map));
          });
        }
      } else if (ev.type === "message") {
        upsertMessageInMemory(ev.cached);
        const acc = manager.getAccount(ev.accountKey);
        if (acc && ev.message.author_id !== acc.payload.user_id) {
          const convKey = `${ev.accountKey}::${ev.channelId}`;
          const isFocusedActive = document.hasFocus() && activeConvKeyRef.current === convKey;
          if (!isFocusedActive) {
            const body = typeof ev.message.envelope.body === "string" ? ev.message.envelope.body : "New message";
            const dm = acc.dms.find((d) => d.channel_id === ev.channelId);
            if (dm) {
              if (!dm.muted) {
                playCue(prefsRef.current, "message");
                const title = `${ev.cached.author_name} (${acc.payload.server_name})`;
                void maybeNotify(prefsRef.current, "dm", title, body);
              }
            } else {
              const ch = acc.channels.find((c) => c.id === ev.channelId);
              const rs = acc.readStates.get(ev.channelId);
              if (ch && !rs?.muted && isMentioned(body, acc.payload.username)) {
                playCue(prefsRef.current, "message");
                const title = `#${ch.name} · ${ev.cached.author_name} (${acc.payload.server_name})`;
                void maybeNotify(prefsRef.current, "mention", title, body);
              }
            }
          }
        }
      } else if (ev.type === "message_deleted") {
        void storeDeleteCachedMessage(ev.accountKey, ev.channelId, ev.messageId).then(() =>
          removeMessageInMemory(ev.accountKey, ev.channelId, ev.messageId),
        );
      } else if (ev.type === "key_changed") {
        const id = `${ev.accountKey}::${ev.userId}::${ev.newFp}`;
        setKeyWarnings((prev) =>
          prev.some((w) => w.id === id)
            ? prev
            : [...prev, { id, accountKey: ev.accountKey, userId: ev.userId, peerName: ev.peerName, detail: ev.detail }],
        );
      } else if (ev.type === "dm_call") {
        const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
        const et = String(ev.payload.event_type ?? "");
        const callId = String(ev.payload.call_id ?? "");
        const callIdNorm = norm(callId);
        const acc = manager.getAccount(ev.accountKey);
        const selfIdNorm = acc ? norm(acc.payload.user_id) : "";
        const initiatorId = String(ev.payload.initiator_id ?? ev.payload.caller_id ?? "");
        const dmId = String(ev.payload.dm_id ?? "");
        const activeCallNorm = norm(callManager.getActive()?.callId);
        const activeMatches = Boolean(callIdNorm && activeCallNorm && activeCallNorm === callIdNorm);

        if (
          (et === "dm_call_ring" || et === "dm_call_ringing") &&
          acc &&
          callId &&
          dmId &&
          norm(initiatorId) !== selfIdNorm
        ) {
          const friend = acc.friends.find((f) => norm(f.peer_user_id) === norm(initiatorId));
          const callerName = String(
            friend?.display_name ??
              ev.payload.initiator_handle ??
              ev.payload.caller_display_name ??
              ev.payload.caller_username ??
              "Caller",
          );
          const isVideo = ev.payload.call_type === "video";
          setIncomingCall({
            accountKey: ev.accountKey,
            dmId,
            callId,
            callerName,
            isVideo,
          });
          playCue(prefsRef.current, "ring");
          void maybeNotify(prefsRef.current, "call", "Incoming Call", `${callerName} (${isVideo ? "Video" : "Audio"})`);
        } else if (et === "dm_call_accept") {
          setIncomingCall((cur) => (cur && norm(cur.callId) === callIdNorm ? null : cur));
        } else if (et === "dm_call_end" || et === "dm_call_ended" || et === "dm_call_timeout") {
          setIncomingCall((cur) => (cur && norm(cur.callId) === callIdNorm ? null : cur));
          if (activeMatches) {
            void callManager.leaveCall();
          }
        } else if (et === "dm_call_decline" || et === "dm_call_declined") {
          const isGroup = Boolean(ev.payload.is_group);
          const ended = Boolean(ev.payload.ended);
          const actorNorm = norm(ev.payload.actor_id);
          const shouldClearRing = !isGroup || ended || (selfIdNorm !== "" && actorNorm === selfIdNorm);
          if (shouldClearRing) {
            setIncomingCall((cur) => (cur && norm(cur.callId) === callIdNorm ? null : cur));
          }
          if (activeMatches && (!isGroup || ended)) {
            void callManager.leaveCall();
          }
        }
      } else if (ev.type === "p2p_signal") {
        const acc = manager.getAccount(ev.accountKey);
        if (acc) {
          void p2pManager.handleIncomingSignal(acc, ev.payload).catch((err) => flashToast(`P2P error: ${String(err)}`));
        }
      }
    });
    unsubs.push(off);

    void listen<string>("tray-presence", (event) => {
      const next = event.payload as PresenceStatus;
      updatePrefs({ global_presence: next });
      void manager.setGlobalPresence(next, prefsRef.current.sync_global_presence);
    }).then((fn) => unsubs.push(fn));

    let trayLockTimer: number | null = null;
    const clearTrayLockTimer = () => {
      if (trayLockTimer !== null) {
        window.clearTimeout(trayLockTimer);
        trayLockTimer = null;
      }
    };
    void listen<boolean>("main-window-visibility", (event) => {
      const visible = Boolean(event.payload);
      if (visible) {
        clearTrayLockTimer();
        return;
      }
      clearTrayLockTimer();
      const minutes = Number(prefsRef.current.auto_lock_tray_minutes ?? 0);
      if (minutes > 0) {
        trayLockTimer = window.setTimeout(() => {
          trayLockTimer = null;
          if ((Number(prefsRef.current.auto_lock_tray_minutes ?? 0)) <= 0) return;
          const curCall = callManager.getActive();
          void callManager.leaveCall(curCall ? manager.getAccount(curCall.accountKey) : undefined);
          setIncomingCall(null);
          setOpenConvs([]);
          setActiveConvKey(null);
          setMessagesByConv(new Map());
          void storeLock().then((st) => {
            manager.dispose();
            setKeystore(st);
            setShowPrefs(false);
          });
        }, minutes * 60_000);
      }
    }).then((fn) => unsubs.push(() => {
      clearTrayLockTimer();
      fn();
    }));

    void listen<{ accountKey: string; channelId: string }>("popout-hello", (ev) => {
      const { accountKey, channelId } = ev.payload;
      popoutConvsRef.current.add(`${accountKey}::${channelId}`);
      const acc = manager.getAccount(accountKey);
      if (acc) {
        const dm = acc.dms.find((d) => d.channel_id === channelId);
        const emojiMap = emojiCache.getServerMap(accountKey);
        void emit("popout-meta", {
          accountKey,
          selfUserId: acc.payload.user_id,
          serverName: acc.payload.server_name,
          customEmojis: Object.fromEntries(emojiMap.entries()),
          attachmentPreviews: Object.fromEntries(attachmentPreviewsRef.current.entries()),
        });
        void emit("popout-conv-meta", {
          accountKey,
          channelId,
          peerUserId: dm && !dm.is_group ? dm.peer_id : undefined,
          retentionMode: dm?.retention_mode ?? "archive",
          disappearingTtlSeconds: dm?.disappearing_ttl_seconds ?? null,
          canDeleteOnDelivery:
            Boolean(dm && !dm.is_group) &&
            (manager.supportsDeleteOnDelivery(accountKey) || dm?.retention_mode === "delete_on_delivery"),
        }).catch(() => {});
        const existingMeta = historyMetaRef.current.get(`${accountKey}::${channelId}`);
        if (existingMeta) {
          void emit("popout-history-meta", { accountKey, channelId, meta: existingMeta }).catch(() => {});
        }
        void syncRemoteHistory(accountKey, channelId);
      }
    }).then((fn) => unsubs.push(fn));

    void listen<{
      accountKey: string;
      channelId: string;
      mode: "archive" | "disappearing" | "delete_on_delivery";
      ttl: number | null;
    }>("popout-change-retention", (ev) => {
      const acc = manager.getAccount(ev.payload.accountKey);
      if (!acc) return;
      const dm = acc.dms.find((d) => d.channel_id === ev.payload.channelId);
      if (!dm || dm.is_group) return;
      void manager
        .setDmRetention(ev.payload.accountKey, dm.dm_id, ev.payload.mode, ev.payload.ttl)
        .then(() => {
          void emit("popout-conv-meta", {
            accountKey: ev.payload.accountKey,
            channelId: ev.payload.channelId,
            peerUserId: dm.peer_id,
            retentionMode: dm.retention_mode ?? ev.payload.mode,
            disappearingTtlSeconds: dm.disappearing_ttl_seconds ?? ev.payload.ttl,
            canDeleteOnDelivery:
              manager.supportsDeleteOnDelivery(ev.payload.accountKey) ||
              dm.retention_mode === "delete_on_delivery",
          }).catch(() => {});
        })
        .catch(() => flashToast("Could not update message history setting."));
    }).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; peerUserId: string; peerName: string }>(
      "popout-verify-fingerprint",
      (ev) => {
        void invoke("tray_show_main").catch(() => {});
        setFingerprintTarget({
          accountKey: ev.payload.accountKey,
          peerUserId: ev.payload.peerUserId,
          peerName: ev.payload.peerName,
          channelId: ev.payload.channelId,
        });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string }>("popout-manage-group", (ev) => {
      const acc = manager.getAccount(ev.payload.accountKey);
      if (!acc) return;
      const dm = acc.dms.find((d) => d.channel_id === ev.payload.channelId);
      if (!dm) return;
      void invoke("tray_show_main").catch(() => {});
      setGroupDmModal({ open: true, existing: { accountKey: ev.payload.accountKey, dm } });
    }).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string }>("popout-load-older", (ev) => {
      void loadOlderRemoteHistory(ev.payload.accountKey, ev.payload.channelId);
    }).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; video: boolean; title: string }>(
      "popout-start-call",
      (ev) => {
        const acc = manager.getAccount(ev.payload.accountKey);
        if (!acc) return;
        const dm = acc.dms.find((d) => d.channel_id === ev.payload.channelId);
        if (dm) {
          void invoke("tray_show_main").catch(() => {});
          void startCall(ev.payload.accountKey, dm.dm_id, ev.payload.video, ev.payload.title);
        }
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; p2p: boolean }>(
      "popout-send-file",
      (ev) => {
        void invoke("tray_show_main").catch(() => {});
        triggerFilePicker(ev.payload.accountKey, ev.payload.channelId, ev.payload.p2p);
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; meta: AttachmentMeta }>(
      "popout-download-attachment",
      (ev) => {
        const acc = manager.getAccount(ev.payload.accountKey);
        if (!acc) return;
        void attachmentCache.downloadAndSave(acc, ev.payload.channelId, ev.payload.meta).catch((err) => flashToast(String(err)));
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ requestId?: string; accountKey: string; channelId: string; body: string; replyToId: string | null }>(
      "popout-send-message",
      (ev) => {
        const { requestId, accountKey, channelId, body, replyToId } = ev.payload;
        void sendMessage(accountKey, channelId, body, replyToId)
          .then(() => {
            if (requestId) void emit("popout-action-result", { requestId, ok: true }).catch(() => {});
          })
          .catch((err) => {
            const msg = String(err);
            flashToast(msg);
            if (requestId) void emit("popout-action-result", { requestId, ok: false, error: msg }).catch(() => {});
          });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ requestId?: string; accountKey: string; channelId: string; messageId: string; body: string }>(
      "popout-edit-message",
      (ev) => {
        const { requestId, accountKey, channelId, messageId, body } = ev.payload;
        void editMessage(accountKey, channelId, messageId, body)
          .then(() => {
            if (requestId) void emit("popout-action-result", { requestId, ok: true }).catch(() => {});
          })
          .catch((err) => {
            const msg = String(err);
            flashToast(msg);
            if (requestId) void emit("popout-action-result", { requestId, ok: false, error: msg }).catch(() => {});
          });
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ requestId?: string; accountKey: string; channelId: string; messageId: string }>(
      "popout-delete-message",
      (ev) => {
        const { requestId, accountKey, channelId, messageId } = ev.payload;
        void deleteMessage(accountKey, channelId, messageId)
          .then(() => {
            if (requestId) void emit("popout-action-result", { requestId, ok: true }).catch(() => {});
          })
          .catch((err) => {
            const msg = String(err);
            flashToast(msg);
            if (requestId) void emit("popout-action-result", { requestId, ok: false, error: msg }).catch(() => {});
          });
      },
    ).then((fn) => unsubs.push(fn));

    return () => {
      alive = false;
      for (const u of unsubs) u();
    };
  }, [keystore?.unlocked]);

  const updatePrefs = (patch: Partial<PagerPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      void storeSavePreferences(next);
      return next;
    });
  };

  const setLaunchAtStartup = async (enabled: boolean) => {
    try {
      const actual = await invoke<boolean>("autostart_set_enabled", { enabled });
      updatePrefs({ launch_at_startup: actual });
      flashToast(actual ? "Campfire Pager will launch at system startup" : "Removed Campfire Pager from system startup");
    } catch (err) {
      flashToast(`Could not update startup setting: ${String(err)}`);
    }
  };

  const openConversation = (conv: ConversationRef, forcePopout = false) => {
    const shouldPopout = forcePopout || prefsRef.current.layout_mode === "compact";
    if (shouldPopout) {
      popoutConvsRef.current.add(`${conv.accountKey}::${conv.channelId}`);
      void syncRemoteHistory(conv.accountKey, conv.channelId);
      void invoke("open_popout_window", {
        popoutId: `${conv.channelId.slice(0, 24)}`,
        title: conv.title,
        accountKey: conv.accountKey,
        channelId: conv.channelId,
        kind: conv.kind,
      }).catch((err) => flashToast(String(err)));
      return;
    }
    const key = `${conv.accountKey}::${conv.channelId}`;
    const acc = manager.getAccount(conv.accountKey);
    if (acc) {
      const rs = acc.readStates.get(conv.channelId);
      const dm = acc.dms.find((d) => d.channel_id === conv.channelId);
      if (rs && rs.unread_count > 0 && rs.last_read_message_id) {
        setLastReadByConv((prev) => new Map(prev).set(key, rs.last_read_message_id));
      } else if (dm && dm.unread_count === 0) {
        setLastReadByConv((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }
    }
    setOpenConvs((prev) => (prev.some((c) => `${c.accountKey}::${c.channelId}` === key) ? prev : [...prev, conv]));
    setActiveConvKey(key);
    void syncRemoteHistory(conv.accountKey, conv.channelId);
    if (acc) {
      void acc.client.markChannelRead(conv.channelId).catch(() => {});
      void manager.updateReadStateLocal(conv.accountKey, conv.channelId, 0);
    }
  };

  const handleJumpSearch = (hit: SearchHit) => {
    const acc = manager.getAccount(hit.account_key);
    if (!acc) return;
    const dm = acc.dms.find((d) => d.channel_id === hit.channel_id);
    const ch = acc.channels.find((c) => c.id === hit.channel_id);
    openConversation({
      accountKey: hit.account_key,
      channelId: hit.channel_id,
      kind: dm ? (dm.is_group ? "group_dm" : "dm") : "channel",
      title: dm ? dm.peer_display_name : ch ? `#${ch.name}` : "Conversation",
      serverName: acc.payload.server_name,
      peerUserId: dm && !dm.is_group ? dm.peer_id : undefined,
    });
  };

  const startCall = async (accountKey: string, dmId: string, video: boolean, title: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) return;
    const dm = acc.dms.find((d) => d.dm_id === dmId || d.channel_id === dmId);
    const cekChannelId = dm?.channel_id ?? dmId;
    try {
      await manager.ensureChannelCek(accountKey, cekChannelId, { isDm: true });
      const state = await acc.client.ringDmCall(dmId, video ? "video" : "audio");
      try {
        await callManager.joinCall(
          acc,
          dmId,
          state.call_id,
          title,
          video,
          {
            input: prefsRef.current.input_device,
            output: prefsRef.current.output_device,
            video: prefsRef.current.video_device,
          },
          null,
          { preferNativeAudio: Boolean(prefsRef.current.prefer_native_audio) },
        );
      } catch (joinErr) {
        await acc.client.endDmCall(dmId, state.call_id).catch(() => {});
        throw joinErr;
      }
    } catch (err) {
      flashToast(`Call failed: ${String(err)}`);
    }
  };

  const triggerFilePicker = (accountKey: string, channelId: string, p2p: boolean) => {
    pendingFileCtxRef.current = { accountKey, channelId, p2p };
    fileInputRef.current?.click();
  };

  const handleFileChosen = async (file: File) => {
    const ctx = pendingFileCtxRef.current;
    pendingFileCtxRef.current = null;
    if (!ctx) return;
    const acc = manager.getAccount(ctx.accountKey);
    if (!acc) return;
    const dm = acc.dms.find((d) => d.channel_id === ctx.channelId);

    if (ctx.p2p) {
      if (!dm || dm.is_group) {
        flashToast("Direct P2P transfers require an online 1:1 DM.");
        return;
      }
      try {
        const { epoch } = await manager.ensureChannelCek(ctx.accountKey, ctx.channelId, { isDm: true });
        await p2pManager.sendFileDirect(acc, dm.dm_id, dm.peer_id, epoch, file);
      } catch (err) {
        flashToast(`P2P transfer failed: ${String(err)}`);
      }
      return;
    }

    try {
      const res = await attachmentCache.uploadEncryptedAttachment(acc, ctx.channelId, file);
      if (res.suggestP2p) {
        const peerFriend = dm && !dm.is_group ? acc.friends.find((f) => f.peer_user_id === dm.peer_id) : undefined;
        if (dm && peerFriend && peerFriend.presence && peerFriend.presence !== "offline") {
          setConfirmDialog({
            title: "File Exceeds Server Limit",
            message: `"${file.name}" (${formatByteSize(file.size)}) exceeds the server upload limit. Send it directly to ${dm.peer_display_name} via encrypted P2P instead?`,
            confirmLabel: "Send via P2P",
            onConfirm: () => {
              setConfirmDialog(null);
              void (async () => {
                try {
                  const { epoch } = await manager.ensureChannelCek(ctx.accountKey, ctx.channelId, { isDm: true });
                  await p2pManager.sendFileDirect(acc, dm.dm_id, dm.peer_id, epoch, file);
                } catch (err) {
                  flashToast(`P2P transfer failed: ${String(err)}`);
                }
              })();
            },
          });
        } else {
          flashToast("File exceeds server upload limit and peer is offline for direct P2P.");
        }
        return;
      }
      if (res.meta) {
        await manager.ensureChannelCek(ctx.accountKey, ctx.channelId);
        const env = { v: 1, kind: "text" as const, body: `📎 Sent file: ${res.meta.filename}`, attachments: [res.meta] };
        const deniable = manager.shouldSendDeniableDm(ctx.accountKey, ctx.channelId);
        let sent: Record<string, any>;
        try {
          sent = await acc.client.sendMessage(ctx.channelId, env as any, { deniable });
        } catch (err) {
          if (isHttpStatus(err, 409)) {
            await manager.ensureChannelCek(ctx.accountKey, ctx.channelId, { forceRefresh: true });
            sent = await acc.client.sendMessage(ctx.channelId, env as any, { deniable });
          } else {
            throw err;
          }
        }
        if (manager.hasActiveDmRatchet(ctx.accountKey, ctx.channelId)) {
          await manager.persistAccount(ctx.accountKey);
        }
        const cached: CachedMessage = {
          account_key: ctx.accountKey,
          channel_id: ctx.channelId,
          message_id: String(sent.id ?? crypto.randomUUID()),
          author_id: acc.payload.user_id,
          author_name: acc.payload.display_name || acc.payload.username,
          epoch: Number(sent.epoch ?? acc.client.getLatestChannelCek(ctx.channelId)?.epoch ?? 1),
          created_at: String(sent.created_at ?? new Date().toISOString()),
          edited_at: null,
          reply_to_id: null,
          message_type: "text",
          body_json: JSON.stringify(env),
          search_text: env.body,
          verified: !deniable,
        };
        await storeUpsertMessages([cached]);
        upsertMessageInMemory(cached);
        flashToast(`Sent encrypted attachment: ${res.meta.filename}`);
      }
    } catch (err) {
      flashToast(`Upload failed: ${String(err)}`);
    }
  };

  if (!keystore) {
    return (
      <div class="empty-stage">
        <div class="muted">Starting Campfire Pager…</div>
      </div>
    );
  }

  if (!keystore.unlocked) {
    return <UnlockScreen status={keystore} onUnlocked={setKeystore} />;
  }

  const activeConv = openConvs.find((c) => `${c.accountKey}::${c.channelId}` === activeConvKey) ?? null;
  const activeAcc = activeConv ? manager.getAccount(activeConv.accountKey) : undefined;

  useEffect(() => {
    if (!activeConv || !activeAcc || activeConv.kind !== "channel") {
      setChannelCommands([]);
      return;
    }
    let alive = true;
    void activeAcc.client
      .listChannelCommands(activeConv.channelId)
      .then((raw) => {
        if (alive) setChannelCommands(parseChannelCommandsPayload(raw));
      })
      .catch(() => {
        if (alive) setChannelCommands([]);
      });
    return () => {
      alive = false;
    };
  }, [activeConv?.accountKey, activeConv?.channelId, activeConv?.kind]);
  const activeMeta = activeConv?.metaContactId
    ? metaContacts.find((m) => m.id === activeConv.metaContactId)
    : undefined;
  const isCompact = prefs.layout_mode === "compact";
  const fpAcc = fingerprintTarget ? manager.getAccount(fingerprintTarget.accountKey) : undefined;

  const statusBannersAndMedia = (
    <>
      {keyWarnings.map((w) => (
        <div class="alert alert-danger alert-banner row-between" key={w.id}>
          <span>
            <strong>Security Warning — Key Changed ({w.peerName}):</strong> {w.detail}
          </span>
          <div class="row-start">
            {w.userId && (
              <button
                class="btn"
                onClick={() =>
                  setFingerprintTarget({
                    accountKey: w.accountKey,
                    peerUserId: w.userId,
                    peerName: w.peerName,
                  })
                }
              >
                Verify Fingerprint
              </button>
            )}
            <button
              class="icon-btn"
              aria-label="Dismiss security warning"
              onClick={() => setKeyWarnings((prev) => prev.filter((item) => item.id !== w.id))}
            >
              ×
            </button>
          </div>
        </div>
      ))}
      {accounts
        .filter((a) => a.missingHistoricalKeysNotice && !dismissedHistKeys.has(a.accountKey))
        .map((a) => (
          <div class="alert alert-warning alert-banner row-between" key={`hist-${a.accountKey}`}>
            <span>
              <strong>{a.payload.server_name}:</strong> Older messages need an existing logged-in device to share historical epoch keys.
            </span>
            <button
              class="icon-btn"
              aria-label="Dismiss notice"
              onClick={() => setDismissedHistKeys((prev) => new Set(prev).add(a.accountKey))}
            >
              ×
            </button>
          </div>
        ))}
      {activeCall && (
        <CallOverlay
          call={activeCall}
          preferredDevices={{
            input: prefs.input_device,
            output: prefs.output_device,
            video: prefs.video_device,
          }}
          onToggleMic={() => void callManager.toggleMic()}
          onToggleCam={() => void callManager.toggleCamera()}
          onEndCall={() => void callManager.leaveCall(manager.getAccount(activeCall.accountKey))}
          onSwitchDevice={(kind, deviceId, label) => {
            void callManager.switchDevice(kind, deviceId, label).catch((err) => flashToast(String(err)));
            if (kind === "audioinput") updatePrefs({ input_device: label });
            if (kind === "audiooutput") updatePrefs({ output_device: label });
            if (kind === "videoinput") updatePrefs({ video_device: label });
          }}
          onPopOut={() => {
            const acc = manager.getAccount(activeCall.accountKey);
            const dm = acc?.dms.find((d) => d.dm_id === activeCall.dmId);
            if (dm) {
              openConversation(
                {
                  accountKey: activeCall.accountKey,
                  channelId: dm.channel_id,
                  kind: dm.is_group ? "group_dm" : "dm",
                  title: activeCall.title,
                  serverName: acc?.payload.server_name ?? "",
                },
                true,
              );
            }
          }}
        />
      )}
    </>
  );

  const transferBar = transfers.length > 0 && (
    <div class="transfer-bar">
      {transfers.map((t) => {
        const pct = t.bytesTotal > 0 ? Math.min(100, Math.round((t.bytesDone / t.bytesTotal) * 100)) : 0;
        return (
          <div key={t.transferId} class="transfer-item">
            <div class="row-between small">
              <span>
                {t.direction === "send" ? "↑" : "↓"} P2P {t.filename} ({t.status}
                {t.error ? `: ${t.error}` : ""})
              </span>
              {(t.status === "negotiating" || t.status === "transferring") && (
                <button class="icon-btn" onClick={() => p2pManager.cancel(t.transferId)}>
                  Cancel
                </button>
              )}
            </div>
            <progress class="progress-native" value={pct} max={100} />
          </div>
        );
      })}
    </div>
  );

  const fileInputEl = (
    <input
      ref={fileInputRef}
      type="file"
      class="sr-hidden"
      onChange={(e) => {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (file) void handleFileChosen(file);
      }}
    />
  );

  return (
    <div class={isCompact ? "app-shell compact-mode" : "app-shell"}>
      <div class={isCompact ? "compact-column" : "sidebar-host"}>
      <Sidebar
        accounts={accounts}
        metaContacts={metaContacts}
        avatarCache={avatarCache}
        prefs={prefs}
        activeConvKey={activeConvKey}
        onUpdatePrefs={updatePrefs}
        onGlobalPresence={(status) => {
          updatePrefs({ global_presence: status });
          void manager.setGlobalPresence(status, prefs.sync_global_presence);
        }}
        onOpenAddAccount={() => setShowOnboarding(true)}
        onOpenPreferences={() => setShowPrefs(true)}
        onOpenNewGroupDm={() => setGroupDmModal({ open: true, existing: null })}
        onOpenConversation={(conv, forcePopout) => openConversation(conv, forcePopout)}
        onContextMenu={(x, y, items) => setCtxMenu({ x, y, items })}
        onStartCall={(ak, dmId, video, title) => void startCall(ak, dmId, video, title)}
        onSendFile={(ak, chId, p2p) => triggerFilePicker(ak, chId, p2p)}
        onVerifyFingerprint={(ak, uid, name, chId) =>
          setFingerprintTarget({ accountKey: ak, peerUserId: uid, peerName: name, channelId: chId })
        }
        onMergeMetaContact={(f) => setMergeSeed(f)}
        onSplitMetaContact={(metaId) => {
          void storeDeleteMetaContact(metaId).then(() => {
            setMetaContacts((prev) => prev.filter((m) => m.id !== metaId));
          });
        }}
        onAddFriend={async (accountKey, handle) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          await acc.client.sendFriendRequest(handle);
          await manager.refreshDirectoryState(accountKey);
          flashToast(
            handle.toLowerCase().startsWith("campfire://contact/")
              ? "Sent friend request via PQ Contact Card"
              : `Sent friend request to ${handle}`,
          );
        }}
        onAcceptFriend={async (accountKey, peerUserId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          await acc.client.acceptFriendRequest(peerUserId);
          await manager.refreshDirectoryState(accountKey);
        }}
        onRemoveFriend={async (accountKey, peerUserId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          const friend = acc.friends.find((f) => f.peer_user_id === peerUserId);
          const name = friend?.display_name || friend?.peer_handle || "this friend";
          setConfirmDialog({
            title: "Remove Friend",
            message: `Remove ${name} from your friend list on ${acc.payload.server_name}?`,
            confirmLabel: "Remove",
            danger: true,
            onConfirm: () => {
              setConfirmDialog(null);
              void acc.client.removeFriend(peerUserId).then(() => manager.refreshDirectoryState(accountKey));
            },
          });
        }}
        onBlockUser={async (accountKey, peerUserId, opts) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          const friend = acc.friends.find((f) => f.peer_user_id === peerUserId);
          const name = friend?.display_name || friend?.peer_handle || "this user";
          const reportSpam = Boolean(opts?.reportSpam);
          setConfirmDialog({
            title: reportSpam ? "Block & Flag Spam" : "Block User",
            message: reportSpam
              ? `Block ${name} and flag their domain as spam on ${acc.payload.server_name}?`
              : `Block ${name} on ${acc.payload.server_name}? They will no longer be able to contact you on this server.`,
            confirmLabel: reportSpam ? "Block & Flag" : "Block",
            danger: true,
            onConfirm: () => {
              setConfirmDialog(null);
              void acc.client
                .blockUser(peerUserId, { reportSpam })
                .then(() => manager.refreshDirectoryState(accountKey));
            },
          });
        }}
        onToggleMute={async (accountKey, channelId, muted) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          await acc.client.setChannelMute(channelId, muted);
          await manager.updateReadStateLocal(accountKey, channelId, 0, muted);
        }}
        onMarkRead={async (accountKey, channelId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          await acc.client.markChannelRead(channelId);
          await manager.updateReadStateLocal(accountKey, channelId, 0);
        }}
        onDmCreated={async (accountKey, channelId) => {
          await manager.refreshDirectoryState(accountKey);
          await manager.ensureChannelCek(accountKey, channelId, { isDm: true }).catch(() => {});
        }}
        onLeaveGroupDm={async (accountKey, dmId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc || !acc.payload.user_id) return;
          await acc.client.removeGroupDmMember(dmId, acc.payload.user_id);
          await manager.refreshDirectoryState(accountKey);
        }}
      />
        {isCompact && (
          <div class="compact-dock">
            {fileInputEl}
            {statusBannersAndMedia}
            {transferBar}
          </div>
        )}
      </div>

      {!isCompact && (
      <main class="canvas">
        {fileInputEl}
        {statusBannersAndMedia}
        {openConvs.length > 0 && (
          <div class="conv-tabs" role="tablist" aria-label="Open conversations">
            {openConvs.map((c) => {
              const key = `${c.accountKey}::${c.channelId}`;
              const isActive = key === activeConvKey;
              return (
                <div
                  class={isActive ? "conv-tab active" : "conv-tab"}
                  key={key}
                  role="presentation"
                >
                  <button
                    type="button"
                    class="conv-tab-btn"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setActiveConvKey(key)}
                  >
                    {c.title}
                  </button>
                  <button
                    type="button"
                    class="conv-tab-close"
                    aria-label={`Close ${c.title}`}
                    onClick={() => {
                      const next = openConvs.filter((x) => `${x.accountKey}::${x.channelId}` !== key);
                      setOpenConvs(next);
                      if (activeConvKey === key) {
                        setActiveConvKey(next.length ? `${next[next.length - 1].accountKey}::${next[next.length - 1].channelId}` : null);
                      }
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeConv && activeAcc ? (
          <ChatView
            conversation={activeConv}
            messages={messagesByConv.get(`${activeConv.accountKey}::${activeConv.channelId}`) ?? []}
            selfUserId={activeAcc.payload.user_id}
            customEmojis={emojisByAccount.get(activeConv.accountKey) ?? new Map()}
            attachmentPreviews={attachmentPreviews}
            lastReadMessageId={lastReadByConv.get(`${activeConv.accountKey}::${activeConv.channelId}`) ?? null}
            historyMeta={historyMetaByConv.get(`${activeConv.accountKey}::${activeConv.channelId}`)}
            onLoadOlderRemote={() => loadOlderRemoteHistory(activeConv.accountKey, activeConv.channelId)}
            metaContact={activeMeta}
            onSendMessage={(body, replyToId) => sendMessage(activeConv.accountKey, activeConv.channelId, body, replyToId)}
            onEditMessage={(mid, body) => editMessage(activeConv.accountKey, activeConv.channelId, mid, body)}
            onDeleteMessage={(mid) => deleteMessage(activeConv.accountKey, activeConv.channelId, mid)}
            onPopOut={() => openConversation(activeConv, true)}
            onStartCall={(video) => {
              const dm = activeAcc.dms.find((d) => d.channel_id === activeConv.channelId);
              if (dm) void startCall(activeConv.accountKey, dm.dm_id, video, activeConv.title);
            }}
            onSendFile={(p2p) => triggerFilePicker(activeConv.accountKey, activeConv.channelId, p2p)}
            onDownloadAttachment={(meta) => {
              void attachmentCache.downloadAndSave(activeAcc, activeConv.channelId, meta).catch((err) => flashToast(String(err)));
            }}
            onManageGroup={() => {
              const dm = activeAcc.dms.find((d) => d.channel_id === activeConv.channelId);
              if (dm) setGroupDmModal({ open: true, existing: { accountKey: activeConv.accountKey, dm } });
            }}
            retentionMode={
              activeConv.kind === "dm"
                ? (activeAcc.dms.find((d) => d.channel_id === activeConv.channelId)?.retention_mode as
                    | "archive"
                    | "disappearing"
                    | "delete_on_delivery"
                    | undefined) ?? "archive"
                : undefined
            }
            disappearingTtlSeconds={
              activeConv.kind === "dm"
                ? activeAcc.dms.find((d) => d.channel_id === activeConv.channelId)?.disappearing_ttl_seconds ?? null
                : null
            }
            canDeleteOnDelivery={
              activeConv.kind === "dm" &&
              (manager.supportsDeleteOnDelivery(activeConv.accountKey) ||
                activeAcc.dms.find((d) => d.channel_id === activeConv.channelId)?.retention_mode ===
                  "delete_on_delivery")
            }
            onChangeRetention={
              activeConv.kind === "dm"
                ? (() => {
                    const dm = activeAcc.dms.find((d) => d.channel_id === activeConv.channelId);
                    if (!dm || dm.is_group) return undefined;
                    return (mode, ttl) => {
                      void manager
                        .setDmRetention(activeConv.accountKey, dm.dm_id, mode, ttl)
                        .catch((err) => flashToast(String(err)));
                    };
                  })()
                : undefined
            }
            onVerifyFingerprint={() =>
              activeConv.peerUserId &&
              setFingerprintTarget({
                accountKey: activeConv.accountKey,
                peerUserId: activeConv.peerUserId,
                peerName: activeConv.title,
                channelId: activeConv.channelId,
              })
            }
            onChangeStatus={(status) => {
              updatePrefs({ global_presence: status });
              void manager.setGlobalPresence(status, prefsRef.current.sync_global_presence);
            }}
            onNotify={flashToast}
            slashCommands={channelCommands}
            onSwitchMetaRoute={async (ak, peerUserId) => {
              const targetAcc = manager.getAccount(ak);
              if (!targetAcc) return;
              let dm = targetAcc.dms.find((d) => !d.is_group && d.peer_id === peerUserId);
              if (!dm) dm = await targetAcc.client.createDm({ peerUserId });
              openConversation({
                ...activeConv,
                accountKey: ak,
                channelId: dm.channel_id,
                serverName: targetAcc.payload.server_name,
                peerUserId,
              });
            }}
            onJumpToSearchHit={handleJumpSearch}
          />
        ) : (
          <div class="empty-stage">
            <h1 class="panel-title">Campfire Pager</h1>
            <p class="muted">
              {accounts.length === 0
                ? "Add your first Campfire server and account to see your consolidated buddy list."
                : "Double-click a buddy, group DM, or text channel on the left to start chatting."}
            </p>
            {accounts.length === 0 && (
              <button class="btn btn-primary" onClick={() => setShowOnboarding(true)}>
                Add Account / Server
              </button>
            )}
          </div>
        )}

        {transferBar}
      </main>
      )}

      {showOnboarding && (
        <OnboardingModal
          manager={manager}
          canClose={accounts.length > 0}
          onClose={() => setShowOnboarding(false)}
          onSuccess={(msg) => flashToast(msg)}
        />
      )}

      {showPrefs && (
        <PreferencesModal
          prefs={prefs}
          keystoreStatus={keystore}
          accounts={accounts}
          onUpdatePrefs={updatePrefs}
          onToggleAutostart={(enabled) => void setLaunchAtStartup(enabled)}
          onKeystoreChange={setKeystore}
          onRemoveAccount={(ak) => {
            const acc = manager.getAccount(ak);
            setConfirmDialog({
              title: "Remove Account",
              message: `Remove ${acc ? `${acc.payload.username} @ ${acc.payload.server_name}` : ak} from this device? Local cached messages and keys for this account will be deleted.`,
              confirmLabel: "Remove Account",
              danger: true,
              onConfirm: () => {
                setConfirmDialog(null);
                void manager.removeAccount(ak);
              },
            });
          }}
          onToggleAccount={(ak, en) => void manager.setAccountEnabled(ak, en)}
          onAccountPresenceOverride={(ak, st) => void manager.setAccountPresenceOverride(ak, st)}
          onLockNow={() => {
            const curCall = callManager.getActive();
            void callManager.leaveCall(curCall ? manager.getAccount(curCall.accountKey) : undefined);
            setIncomingCall(null);
            setOpenConvs([]);
            setActiveConvKey(null);
            setMessagesByConv(new Map());
            void storeLock().then((st) => {
              manager.dispose();
              setKeystore(st);
              setShowPrefs(false);
            });
          }}
          onClose={() => setShowPrefs(false)}
        />
      )}

      {groupDmModal.open && (
        <GroupDmModal
          accounts={accounts}
          existingDm={groupDmModal.existing}
          onEnsureChannelCek={(accountKey, channelId, isDm) =>
            manager.ensureChannelCek(accountKey, channelId, { isDm })
          }
          onPersistAccount={(accountKey) => manager.persistAccount(accountKey)}
          onDone={() => {
            for (const a of accounts) void manager.refreshDirectoryState(a.accountKey);
          }}
          onClose={() => setGroupDmModal({ open: false })}
        />
      )}

      {mergeSeed && (
        <MetaContactModal
          seed={mergeSeed}
          accounts={accounts}
          onSave={(mc) => {
            void storeUpsertMetaContact(mc).then(() => {
              setMetaContacts((prev) => [...prev, mc]);
              flashToast(`Merged into meta-contact "${mc.displayName}"`);
            });
          }}
          onClose={() => setMergeSeed(null)}
        />
      )}

      {fingerprintTarget && fpAcc && (
        <FingerprintModal
          acc={fpAcc}
          peerUserId={fingerprintTarget.peerUserId}
          peerName={fingerprintTarget.peerName}
          channelId={fingerprintTarget.channelId}
          onClose={() => setFingerprintTarget(null)}
        />
      )}

      {confirmDialog && (
        <ConfirmModal
          title={confirmDialog.title}
          message={confirmDialog.message}
          detail={confirmDialog.detail}
          confirmLabel={confirmDialog.confirmLabel}
          cancelLabel={confirmDialog.cancelLabel}
          danger={confirmDialog.danger}
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => {
            const cb = confirmDialog.onCancel;
            setConfirmDialog(null);
            cb?.();
          }}
        />
      )}

      {incomingCall && (
        <div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Incoming Call">
          <div class="panel-card modal-card">
            <h2 class="panel-title">Incoming {incomingCall.isVideo ? "Video" : "Audio"} Call</h2>
            <p class="muted">{incomingCall.callerName} is calling you with PQ/SFrame E2EE.</p>
            <div class="row-end">
              <button
                class="btn btn-danger"
                onClick={() => {
                  const acc = manager.getAccount(incomingCall.accountKey);
                  if (acc) void acc.client.declineDmCall(incomingCall.dmId, incomingCall.callId).catch(() => {});
                  setIncomingCall(null);
                }}
              >
                Decline
              </button>
              <button
                class="btn btn-primary"
                autoFocus
                onClick={() => {
                  const cur = incomingCall;
                  setIncomingCall(null);
                  const acc = manager.getAccount(cur.accountKey);
                  if (!acc) return;
                  void (async () => {
                    try {
                      const dm = acc.dms.find((d) => d.dm_id === cur.dmId || d.channel_id === cur.dmId);
                      const cekChannelId = dm?.channel_id ?? cur.dmId;
                      await manager.ensureChannelCek(cur.accountKey, cekChannelId, { isDm: true });
                      const accepted = await acc.client.acceptDmCall(cur.dmId, cur.callId);
                      await callManager.joinCall(
                        acc,
                        cur.dmId,
                        cur.callId,
                        cur.callerName,
                        cur.isVideo,
                        {
                          input: prefsRef.current.input_device,
                          output: prefsRef.current.output_device,
                          video: prefsRef.current.video_device,
                        },
                        accepted.federated_join ?? null,
                        { preferNativeAudio: Boolean(prefsRef.current.prefer_native_audio) },
                      );
                    } catch (err) {
                      flashToast(`Failed joining call: ${String(err)}`);
                    }
                  })();
                }}
              >
                Accept
              </button>
            </div>
          </div>
        </div>
      )}

      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />
      )}

      {toast && <div class="toast-bar" role="status" aria-live="polite">{toast}</div>}
    </div>
  );
}
