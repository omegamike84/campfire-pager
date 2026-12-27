import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { isE2EESupported } from "livekit-client";
import type { DmThread, PresenceStatus } from "@campfire/sdk/browser";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CallOverlay } from "./components/CallOverlay";
import { ChatView } from "./components/ChatView";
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
import { AccountManager, type AccountRuntimeState } from "./services/accountManager";
import { AvatarCache } from "./services/avatarCache";
import { CallManager, type ActiveCallState } from "./services/callManager";
import { EmojiCache } from "./services/emojiCache";
import { AttachmentCache } from "./services/fileTransfer";
import { maybeNotify } from "./services/notifications";
import { P2pTransferManager, type TransferProgress } from "./services/p2pTransfer";
import { playCue } from "./services/sounds";
import {
  DEFAULT_PREFERENCES,
  type AttachmentMeta,
  type CachedMessage,
  type ConversationRef,
  type KeystoreStatus,
  type MessageBodyData,
  type MetaContact,
  type PagerPreferences,
  type SearchHit,
} from "./types";

function applyTheme(prefs: PagerPreferences): void {
  const root = document.documentElement;
  root.style.setProperty("--ui-scale", String(prefs.ui_scale));
  if (prefs.theme_mode === "system") {
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
    root.dataset.theme = prefersDark ? "dark" : "light";
  } else {
    root.dataset.theme = prefs.theme_mode;
  }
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
  const [accounts, setAccounts] = useState<AccountRuntimeState[]>([]);
  const [metaContacts, setMetaContacts] = useState<MetaContact[]>([]);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);
  const [groupDmModal, setGroupDmModal] = useState<{ open: boolean; existing?: { accountKey: string; dm: DmThread } | null }>({ open: false });
  const [mergeSeed, setMergeSeed] = useState<{ accountKey: string; peerUserId: string; handle: string; displayName: string } | null>(null);
  const [fingerprintTarget, setFingerprintTarget] = useState<{ accountKey: string; peerUserId: string; peerName: string; channelId?: string } | null>(null);

  const [openConvs, setOpenConvs] = useState<ConversationRef[]>([]);
  const [activeConvKey, setActiveConvKey] = useState<string | null>(null);
  const [messagesByConv, setMessagesByConv] = useState<Map<string, CachedMessage[]>>(new Map());
  const [lastReadByConv, setLastReadByConv] = useState<Map<string, string | null>>(new Map());
  const [attachmentPreviews, setAttachmentPreviews] = useState<Map<string, string>>(new Map());
  const [dismissedHistKeys, setDismissedHistKeys] = useState<Set<string>>(new Set());
  const [emojisByAccount, setEmojisByAccount] = useState<Map<string, Map<string, string>>>(new Map());
  const [toast, setToast] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  const flashToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4500);
  };

  useEffect(() => {
    prefsRef.current = prefs;
    applyTheme(prefs);
    void invoke("tray_set_behavior", {
      minimizeToTray: prefs.minimize_to_tray,
      closeToTray: prefs.close_to_tray,
    }).catch(() => {});
  }, [prefs]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (prefsRef.current.theme_mode === "system") applyTheme(prefsRef.current);
    };
    mq?.addEventListener("change", onChange);
    return () => mq?.removeEventListener("change", onChange);
  }, []);

  // Boot probe & keystore status
  useEffect(() => {
    let alive = true;
    void (async () => {
      const hasRtpScriptTransform = typeof (globalThis as any).RTCRtpScriptTransform === "function";
      const hasCreateEncodedStreams =
        typeof (globalThis as any).RTCRtpSender?.prototype?.createEncodedStreams === "function";
      let livekitE2eeSupported = false;
      try {
        livekitE2eeSupported = isE2EESupported();
      } catch {
        livekitE2eeSupported = false;
      }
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
            rssKb,
            userAgent: navigator.userAgent,
          }),
        });
      } catch {
        // outside Tauri
      }

      try {
        const [st, loadedPrefs] = await Promise.all([storeStatus(), storeLoadPreferences()]);
        if (!alive) return;
        setPrefs(loadedPrefs);
        setKeystore(st);
        if (loadedPrefs.start_minimized) {
          void invoke<boolean>("tray_hide_main").then((hidden) => {
            if (!hidden) {
              void import("@tauri-apps/api/window").then((m) => m.getCurrentWindow().minimize()).catch(() => {});
            }
          }).catch(() => {});
        }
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

  const reloadConversationMessages = async (accountKey: string, channelId: string) => {
    const cached = await storeListMessages(accountKey, channelId, 500).catch(() => []);
    setMessagesByConv((prev) => {
      const next = new Map(prev);
      next.set(`${accountKey}::${channelId}`, cached);
      return next;
    });
    void emit("popout-message-update", { accountKey, channelId }).catch(() => {});

    const acc = manager.getAccount(accountKey);
    if (acc) {
      for (const m of cached) {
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
            });
          }
        } catch {
          // ignore non-JSON body
        }
      }
    }
  };

  const syncRemoteHistory = async (accountKey: string, channelId: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) return;
    await reloadConversationMessages(accountKey, channelId);
    try {
      if (!acc.client.getLatestChannelCek(channelId)) {
        await acc.client.fetchAndUnwrapEnvelopes(channelId, 1).catch(() => 0);
      }
      const remote = await acc.client.listMessages(channelId, 50);
      const mapped: CachedMessage[] = remote.map((dec) => {
        const bodyStr = typeof dec.envelope.body === "string" ? dec.envelope.body : "";
        const authorName =
          acc.friends.find((f) => f.peer_user_id === dec.author_id)?.display_name ||
          (dec.author_id === acc.payload.user_id ? acc.payload.display_name : dec.author_id.slice(0, 8));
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
      await storeUpsertMessages(mapped, 500);
      await reloadConversationMessages(accountKey, channelId);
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
      }).catch(() => {});
    } catch {
      // keep cached history visible offline
    }
  };

  const sendMessage = async (accountKey: string, channelId: string, body: string, replyToId?: string | null) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    if (!acc.client.getLatestChannelCek(channelId)) {
      await acc.client.fetchAndUnwrapEnvelopes(channelId, 1).catch(() => 0);
    }
    const env = { v: 1, kind: "text" as const, body };
    const sent = await acc.client.sendMessage(channelId, env, { replyToId: replyToId ?? undefined });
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
      verified: true,
    };
    await storeUpsertMessages([cached]);
    await reloadConversationMessages(accountKey, channelId);
  };

  const editMessage = async (accountKey: string, channelId: string, messageId: string, body: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    const cur = await storeListMessages(accountKey, channelId, 500);
    const target = cur.find((m) => m.message_id === messageId);
    const epoch = target?.epoch ?? acc.client.getLatestChannelCek(channelId)?.epoch ?? 1;
    await acc.client.editMessage(channelId, messageId, { v: 1, kind: "text", body }, epoch);
    if (target) {
      target.body_json = JSON.stringify({ v: 1, kind: "text", body });
      target.search_text = body;
      target.edited_at = new Date().toISOString();
      await storeUpsertMessages([target]);
      await reloadConversationMessages(accountKey, channelId);
    }
  };

  const deleteMessage = async (accountKey: string, channelId: string, messageId: string) => {
    const acc = manager.getAccount(accountKey);
    if (!acc) throw new Error("Account disconnected");
    await acc.client.deleteMessage(channelId, messageId);
    await storeDeleteCachedMessage(accountKey, channelId, messageId);
    await reloadConversationMessages(accountKey, channelId);
  };

  // Hydrate accounts & events once unlocked
  useEffect(() => {
    if (!keystore?.unlocked) return;
    const unsubs: Array<() => void> = [];
    unsubs.push(callManager.onChange(setActiveCall));
    unsubs.push(p2pManager.onChange(setTransfers));

    void (async () => {
      const mcs = await storeListMetaContacts();
      setMetaContacts(mcs);
      await manager.initialize(prefsRef.current.global_presence, prefsRef.current.sync_global_presence);
      setAccounts(manager.getAccounts());
      if (manager.getAccounts().length === 0) {
        setShowOnboarding(true);
      }
    })();

    const off = manager.onEvent((ev) => {
      if (ev.type === "accounts_changed") {
        setAccounts([...manager.getAccounts()]);
        void invoke("tray_set_unread_badge", { count: manager.getTotalUnreadCount() }).catch(() => {});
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
        void reloadConversationMessages(ev.accountKey, ev.channelId);
        const acc = manager.getAccount(ev.accountKey);
        if (acc && ev.message.author_id !== acc.payload.user_id) {
          playCue(prefsRef.current, "message");
          const body = typeof ev.message.envelope.body === "string" ? ev.message.envelope.body : "New message";
          void maybeNotify(prefsRef.current, "dm", acc.payload.server_name, body);
        }
      } else if (ev.type === "message_deleted") {
        void storeDeleteCachedMessage(ev.accountKey, ev.channelId, ev.messageId).then(() =>
          reloadConversationMessages(ev.accountKey, ev.channelId),
        );
      } else if (ev.type === "key_changed") {
        flashToast(`Security warning: key changed for peer ${ev.userId}`);
      } else if (ev.type === "dm_call") {
        const et = String(ev.payload.event_type ?? "");
        const acc = manager.getAccount(ev.accountKey);
        if (et === "dm_call_ringing" && ev.payload.caller_id !== acc?.payload.user_id) {
          const callerName = String(ev.payload.caller_display_name ?? ev.payload.caller_username ?? "Caller");
          const isVideo = ev.payload.call_type === "video";
          setIncomingCall({
            accountKey: ev.accountKey,
            dmId: String(ev.payload.dm_id),
            callId: String(ev.payload.call_id),
            callerName,
            isVideo,
          });
          playCue(prefsRef.current, "ring");
          void maybeNotify(prefsRef.current, "call", "Incoming Call", `${callerName} (${isVideo ? "Video" : "Audio"})`);
        } else if (et === "dm_call_ended" || et === "dm_call_declined") {
          setIncomingCall((cur) => (cur && cur.callId === String(ev.payload.call_id) ? null : cur));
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

    void listen<{ accountKey: string; channelId: string }>("popout-hello", (ev) => {
      const acc = manager.getAccount(ev.payload.accountKey);
      if (acc) {
        const emojiMap = emojiCache.getServerMap(ev.payload.accountKey);
        void emit("popout-meta", {
          accountKey: ev.payload.accountKey,
          selfUserId: acc.payload.user_id,
          serverName: acc.payload.server_name,
          customEmojis: Object.fromEntries(emojiMap.entries()),
        });
      }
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

    void listen<{ accountKey: string; channelId: string; body: string; replyToId: string | null }>(
      "popout-send-message",
      (ev) => {
        void sendMessage(ev.payload.accountKey, ev.payload.channelId, ev.payload.body, ev.payload.replyToId).catch(
          (err) => flashToast(String(err)),
        );
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; messageId: string; body: string }>(
      "popout-edit-message",
      (ev) => {
        void editMessage(ev.payload.accountKey, ev.payload.channelId, ev.payload.messageId, ev.payload.body).catch(
          (err) => flashToast(String(err)),
        );
      },
    ).then((fn) => unsubs.push(fn));

    void listen<{ accountKey: string; channelId: string; messageId: string }>(
      "popout-delete-message",
      (ev) => {
        void deleteMessage(ev.payload.accountKey, ev.payload.channelId, ev.payload.messageId).catch(
          (err) => flashToast(String(err)),
        );
      },
    ).then((fn) => unsubs.push(fn));

    return () => {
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

  const openConversation = (conv: ConversationRef, forcePopout = false) => {
    if (forcePopout) {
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
    try {
      const state = await acc.client.ringDmCall(dmId, video ? "video" : "audio");
      await callManager.joinCall(acc, dmId, state.call_id, title, video, {
        input: prefsRef.current.input_device,
        output: prefsRef.current.output_device,
        video: prefsRef.current.video_device,
      });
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
      const epoch = acc.client.getLatestChannelCek(ctx.channelId)?.epoch ?? dm.current_key_epoch ?? 1;
      try {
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
          const ok = window.confirm(
            `"${file.name}" exceeds the server upload limit. Send it directly to ${dm.peer_display_name} via encrypted P2P instead?`,
          );
          if (ok) {
            const epoch = acc.client.getLatestChannelCek(ctx.channelId)?.epoch ?? dm.current_key_epoch ?? 1;
            await p2pManager.sendFileDirect(acc, dm.dm_id, dm.peer_id, epoch, file);
          }
        } else {
          flashToast("File exceeds server upload limit and peer is offline for direct P2P.");
        }
        return;
      }
      if (res.meta) {
        const env = { v: 1, kind: "text" as const, body: `📎 Sent file: ${res.meta.filename}`, attachments: [res.meta] };
        await acc.client.sendMessage(ctx.channelId, env as any);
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
  const activeMeta = activeConv?.metaContactId
    ? metaContacts.find((m) => m.id === activeConv.metaContactId)
    : undefined;
  const fpAcc = fingerprintTarget ? manager.getAccount(fingerprintTarget.accountKey) : undefined;

  return (
    <div class="app-shell">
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
          flashToast(`Sent friend request to ${handle}`);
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
          await acc.client.removeFriend(peerUserId);
          await manager.refreshDirectoryState(accountKey);
        }}
        onBlockUser={async (accountKey, peerUserId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc) return;
          await acc.client.blockUser(peerUserId);
          await manager.refreshDirectoryState(accountKey);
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
        onLeaveGroupDm={async (accountKey, dmId) => {
          const acc = manager.getAccount(accountKey);
          if (!acc || !acc.payload.user_id) return;
          await acc.client.removeGroupDmMember(dmId, acc.payload.user_id);
          await manager.refreshDirectoryState(accountKey);
        }}
      />

      <main class="canvas">
        <input
          ref={fileInputRef}
          type="file"
          style={{ display: "none" }}
          onChange={(e) => {
            const input = e.target as HTMLInputElement;
            const file = input.files?.[0];
            input.value = "";
            if (file) void handleFileChosen(file);
          }}
        />
        {accounts
          .filter((a) => a.missingHistoricalKeysNotice && !dismissedHistKeys.has(a.accountKey))
          .map((a) => (
            <div class="alert alert-warning row-between" style={{ margin: "6px 10px 0" }} key={`hist-${a.accountKey}`}>
              <span>
                <strong>{a.payload.server_name}:</strong> Older messages need an existing logged-in device to share historical epoch keys.
              </span>
              <button
                class="icon-btn"
                onClick={() => setDismissedHistKeys((prev) => new Set(prev).add(a.accountKey))}
              >
                ×
              </button>
            </div>
          ))}
        {activeCall && (
          <CallOverlay
            call={activeCall}
            onToggleMic={() => void callManager.toggleMic()}
            onToggleCam={() => void callManager.toggleCamera()}
            onEndCall={() => void callManager.leaveCall(manager.getAccount(activeCall.accountKey))}
            onSwitchDevice={(kind, deviceId, label) => {
              void callManager.switchDevice(kind, deviceId).catch((err) => flashToast(String(err)));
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
        {openConvs.length > 0 && (
          <div class="conv-tabs">
            {openConvs.map((c) => {
              const key = `${c.accountKey}::${c.channelId}`;
              return (
                <div class={key === activeConvKey ? "conv-tab active" : "conv-tab"} key={key} onClick={() => setActiveConvKey(key)}>
                  <span>{c.title}</span>
                  <button
                    class="conv-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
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
            onVerifyFingerprint={() =>
              activeConv.peerUserId &&
              setFingerprintTarget({
                accountKey: activeConv.accountKey,
                peerUserId: activeConv.peerUserId,
                peerName: activeConv.title,
                channelId: activeConv.channelId,
              })
            }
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
      </main>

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
          onKeystoreChange={setKeystore}
          onRemoveAccount={(ak) => void manager.removeAccount(ak)}
          onToggleAccount={(ak, en) => void manager.setAccountEnabled(ak, en)}
          onAccountPresenceOverride={(ak, st) => void manager.setAccountPresenceOverride(ak, st)}
          onLockNow={() => {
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

      {transfers.length > 0 && (
        <div class="transfer-bar" style={{ position: "fixed", left: "276px", right: "16px", bottom: "12px", border: "1px solid var(--border-subtle)", borderRadius: "8px", zIndex: 70 }}>
          {transfers.map((t) => {
            const pct = t.bytesTotal > 0 ? Math.round((t.bytesDone / t.bytesTotal) * 100) : 0;
            return (
              <div key={t.transferId} class="stack" style={{ gap: "2px" }}>
                <div class="row-between small">
                  <span>{t.direction === "send" ? "↑" : "↓"} P2P {t.filename} ({t.status}{t.error ? `: ${t.error}` : ""})</span>
                  {(t.status === "negotiating" || t.status === "transferring") && (
                    <button class="icon-btn" onClick={() => p2pManager.cancel(t.transferId)}>Cancel</button>
                  )}
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {incomingCall && (
        <div class="modal-backdrop">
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
                onClick={() => {
                  const cur = incomingCall;
                  setIncomingCall(null);
                  const acc = manager.getAccount(cur.accountKey);
                  if (!acc) return;
                  void (async () => {
                    try {
                      await acc.client.acceptDmCall(cur.dmId, cur.callId);
                      await callManager.joinCall(acc, cur.dmId, cur.callId, cur.callerName, cur.isVideo, {
                        input: prefsRef.current.input_device,
                        output: prefsRef.current.output_device,
                        video: prefsRef.current.video_device,
                      });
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

      {toast && <div class="toast-bar">{toast}</div>}
    </div>
  );
}
