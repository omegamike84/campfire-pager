import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { isE2EESupported } from "livekit-client";
import type { DmThread, PresenceStatus } from "@campfire/sdk/browser";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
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
import { EmojiCache } from "./services/emojiCache";
import { maybeNotify } from "./services/notifications";
import { playCue } from "./services/sounds";
import {
  DEFAULT_PREFERENCES,
  type CachedMessage,
  type ConversationRef,
  type KeystoreStatus,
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
      } catch (err) {
        if (!alive) return;
        flashToast(`Keystore init error: ${String(err)}`);
      }
    })();

    return () => {
      alive = false;
      manager.dispose();
      avatarCache.dispose();
      emojiCache.dispose();
    };
  }, [manager, avatarCache, emojiCache]);

  const reloadConversationMessages = async (accountKey: string, channelId: string) => {
    const cached = await storeListMessages(accountKey, channelId, 500).catch(() => []);
    setMessagesByConv((prev) => {
      const next = new Map(prev);
      next.set(`${accountKey}::${channelId}`, cached);
      return next;
    });
    void emit("popout-message-update", { accountKey, channelId }).catch(() => {});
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
        void emit("popout-meta", {
          accountKey: ev.payload.accountKey,
          selfUserId: acc.payload.user_id,
          serverName: acc.payload.server_name,
        });
      }
    }).then((fn) => unsubs.push(fn));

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
    setOpenConvs((prev) => (prev.some((c) => `${c.accountKey}::${c.channelId}` === key) ? prev : [...prev, conv]));
    setActiveConvKey(key);
    void syncRemoteHistory(conv.accountKey, conv.channelId);
    const acc = manager.getAccount(conv.accountKey);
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
        onStartCall={(_ak, _dmId, video, title) => flashToast(`${video ? "Video" : "Audio"} call to ${title} arrives in Phase 4`)}
        onSendFile={() => flashToast("Encrypted file transfers arrive in Phase 4")}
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
            metaContact={activeMeta}
            onSendMessage={(body, replyToId) => sendMessage(activeConv.accountKey, activeConv.channelId, body, replyToId)}
            onEditMessage={(mid, body) => editMessage(activeConv.accountKey, activeConv.channelId, mid, body)}
            onDeleteMessage={(mid) => deleteMessage(activeConv.accountKey, activeConv.channelId, mid)}
            onPopOut={() => openConversation(activeConv, true)}
            onStartCall={(video) => flashToast(`${video ? "Video" : "Audio"} call arrives in Phase 4`)}
            onSendFile={() => flashToast("Encrypted file transfers arrive in Phase 4")}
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

      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />
      )}

      {toast && <div class="toast-bar">{toast}</div>}
    </div>
  );
}
