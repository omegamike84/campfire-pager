import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isE2EESupported } from "livekit-client";
import type { PresenceStatus } from "@campfire/sdk/browser";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ContextMenu, type ContextMenuItem } from "./components/ContextMenu";
import { OnboardingModal } from "./components/OnboardingModal";
import { PreferencesModal } from "./components/PreferencesModal";
import { Sidebar } from "./components/Sidebar";
import { UnlockScreen } from "./components/UnlockScreen";
import {
  storeDeleteMetaContact,
  storeListMetaContacts,
  storeLoadPreferences,
  storeLock,
  storeSavePreferences,
  storeStatus,
  storeUpsertMetaContact,
} from "./sdk/storeClient";
import { AccountManager, type AccountRuntimeState } from "./services/accountManager";
import { AvatarCache } from "./services/avatarCache";
import { maybeNotify } from "./services/notifications";
import { playCue } from "./services/sounds";
import {
  DEFAULT_PREFERENCES,
  type ConversationRef,
  type KeystoreStatus,
  type MetaContact,
  type PagerPreferences,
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
  const [keystore, setKeystore] = useState<KeystoreStatus | null>(null);
  const [prefs, setPrefs] = useState<PagerPreferences>(DEFAULT_PREFERENCES);
  const prefsRef = useRef<PagerPreferences>(DEFAULT_PREFERENCES);
  const [accounts, setAccounts] = useState<AccountRuntimeState[]>([]);
  const [metaContacts, setMetaContacts] = useState<MetaContact[]>([]);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);
  const [openConvs, setOpenConvs] = useState<ConversationRef[]>([]);
  const [activeConvKey, setActiveConvKey] = useState<string | null>(null);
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
    };
  }, [manager, avatarCache]);

  // Hydrate accounts & events once unlocked
  useEffect(() => {
    if (!keystore?.unlocked) return;
    let unsubTray: (() => void) | undefined;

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
      } else if (ev.type === "message") {
        const acc = manager.getAccount(ev.accountKey);
        if (acc && ev.message.author_id !== acc.payload.user_id) {
          playCue(prefsRef.current, "message");
          const body = typeof ev.message.envelope.body === "string" ? ev.message.envelope.body : "New message";
          void maybeNotify(prefsRef.current, "dm", acc.payload.server_name, body);
        }
      } else if (ev.type === "key_changed") {
        flashToast(`Security warning: key changed for peer ${ev.userId}`);
      }
    });

    void listen<string>("tray-presence", (event) => {
      const next = event.payload as PresenceStatus;
      updatePrefs({ global_presence: next });
      void manager.setGlobalPresence(next, prefsRef.current.sync_global_presence);
    }).then((fn) => {
      unsubTray = fn;
    });

    return () => {
      off();
      unsubTray?.();
    };
  }, [keystore?.unlocked]);

  const updatePrefs = (patch: Partial<PagerPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      void storeSavePreferences(next);
      return next;
    });
  };

  const openConversation = (conv: ConversationRef) => {
    const key = `${conv.accountKey}::${conv.channelId}`;
    setOpenConvs((prev) => (prev.some((c) => `${c.accountKey}::${c.channelId}` === key) ? prev : [...prev, conv]));
    setActiveConvKey(key);
    const acc = manager.getAccount(conv.accountKey);
    if (acc) {
      void acc.client.markChannelRead(conv.channelId).catch(() => {});
      void manager.updateReadStateLocal(conv.accountKey, conv.channelId, 0);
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
        onOpenNewGroupDm={() => flashToast("Group DM creation dialog arrives in Phase 3")}
        onOpenConversation={(conv) => openConversation(conv)}
        onContextMenu={(x, y, items) => setCtxMenu({ x, y, items })}
        onStartCall={(_ak, _dmId, video, title) => flashToast(`${video ? "Video" : "Audio"} call to ${title} arrives in Phase 4`)}
        onSendFile={() => flashToast("Encrypted file transfers arrive in Phase 4")}
        onVerifyFingerprint={(_ak, _uid, name) => flashToast(`Safety fingerprint dialog for ${name} arrives in Phase 3`)}
        onMergeMetaContact={(f) => {
          const id = crypto.randomUUID();
          const mc: MetaContact = {
            id,
            displayName: f.displayName,
            members: [{ accountKey: f.accountKey, peerUserId: f.peerUserId, handle: f.handle }],
          };
          void storeUpsertMetaContact(mc).then(() => {
            setMetaContacts((prev) => [...prev, mc]);
            flashToast(`Created meta-contact "${mc.displayName}"`);
          });
        }}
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

        {activeConv ? (
          <div class="empty-stage">
            <h2>{activeConv.title}</h2>
            <p class="muted small">{activeConv.serverName} · Chat view lands in Phase 3</p>
          </div>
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

      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />
      )}

      {toast && <div class="toast-bar">{toast}</div>}
    </div>
  );
}
