import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PresenceStatus } from "@campfire/sdk/browser";
import { userInitials, type AvatarCache } from "../services/avatarCache";
import type { AccountRuntimeState } from "../services/accountManager";
import type { ConversationRef, DisplayPresence, MetaContact, PagerPreferences } from "../types";
import type { ContextMenuItem } from "./ContextMenu";
import { formatIntroTrustTier, isIncomingPendingStatus } from "./sidebarHelpers";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCompactLayout,
  IconFlame,
  IconFullLayout,
  IconHash,
  IconPlus,
  IconSettings,
  IconVideo,
  IconVolumeOff,
} from "./Icons";

const PRESENCE_OPTIONS: Array<{ value: PresenceStatus; label: string; shortLabel: string }> = [
  { value: "online", label: "Online", shortLabel: "Online" },
  { value: "idle", label: "Idle", shortLabel: "Idle" },
  { value: "dnd", label: "Do Not Disturb", shortLabel: "DND" },
];

function PresencePicker({
  value,
  onChange,
}: {
  value: PresenceStatus;
  onChange: (next: PresenceStatus) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = PRESENCE_OPTIONS.find((o) => o.value === value) ?? PRESENCE_OPTIONS[0];

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div class="presence-picker" ref={rootRef}>
      <button
        type="button"
        class={`presence-trigger status-${current.value}`}
        aria-label="Global Presence"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span class={`presence-dot dot-${current.value}`} />
        <span>{current.shortLabel}</span>
        <IconChevronDown size={13} class="presence-caret" />
      </button>
      {open && (
        <div class="presence-menu" role="listbox" aria-label="Set global status">
          {PRESENCE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={opt.value === current.value}
              class={opt.value === current.value ? "presence-option active" : "presence-option"}
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
            >
              <span class={`presence-dot dot-${opt.value}`} />
              <span class="presence-option-label">{opt.label}</span>
              {opt.value === current.value && <IconCheck size={14} class="presence-option-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface ConsolidatedFriend {
  id: string;
  accountKey: string;
  peerUserId: string;
  peerHandle: string;
  displayName: string;
  serverName: string;
  presence: DisplayPresence;
  isFederated: boolean;
  dmChannelId?: string;
  unreadCount: number;
  metaContactId?: string;
  members?: Array<{ accountKey: string; peerUserId: string; peerHandle: string; serverName: string; presence: DisplayPresence }>;
}

interface Props {
  accounts: AccountRuntimeState[];
  metaContacts: MetaContact[];
  avatarCache: AvatarCache;
  prefs: PagerPreferences;
  activeConvKey: string | null;
  onUpdatePrefs: (patch: Partial<PagerPreferences>) => void;
  onGlobalPresence: (status: PresenceStatus) => void;
  onOpenAddAccount: () => void;
  onOpenPreferences: () => void;
  onOpenNewGroupDm: () => void;
  onOpenConversation: (conv: ConversationRef, forcePopout?: boolean) => void;
  onContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  onStartCall: (accountKey: string, dmId: string, video: boolean, title: string) => void;
  onSendFile: (accountKey: string, channelId: string, p2p: boolean) => void;
  onVerifyFingerprint: (accountKey: string, peerUserId: string, peerName: string, channelId?: string) => void;
  onMergeMetaContact: (friendA: { accountKey: string; peerUserId: string; handle: string; displayName: string }) => void;
  onSplitMetaContact: (metaId: string) => void;
  onAddFriend: (accountKey: string, handle: string) => Promise<void>;
  onAcceptFriend: (accountKey: string, peerUserId: string) => Promise<void>;
  onRemoveFriend: (accountKey: string, peerUserId: string) => Promise<void>;
  onBlockUser: (accountKey: string, peerUserId: string, opts?: { reportSpam?: boolean }) => Promise<void>;
  onToggleMute: (accountKey: string, channelId: string, muted: boolean) => Promise<void>;
  onMarkRead: (accountKey: string, channelId: string) => Promise<void>;
  onDmCreated: (accountKey: string, channelId: string) => Promise<void>;
  onLeaveGroupDm: (accountKey: string, dmId: string) => Promise<void>;
}

const PRESENCE_RANK: Record<DisplayPresence, number> = {
  online: 0,
  idle: 1,
  dnd: 2,
  unknown: 3,
  offline: 4,
};

function toDisplayPresence(raw: string | null | undefined): DisplayPresence {
  if (raw === null || raw === undefined) return "unknown";
  if (raw === "online" || raw === "idle" || raw === "dnd" || raw === "offline") return raw;
  return "offline";
}

function AvatarBadge({
  avatarCache,
  acc,
  userId,
  name,
  presence,
}: {
  avatarCache: AvatarCache;
  acc: AccountRuntimeState | undefined;
  userId: string;
  name: string;
  presence: DisplayPresence;
}) {
  const [url, setUrl] = useState<string | null>(
    acc ? avatarCache.getCached(acc.accountKey, userId) : null,
  );
  useEffect(() => {
    if (!acc || !userId) return;
    let alive = true;
    const cached = avatarCache.hasFreshEntry(acc.accountKey, userId);
    if (cached.hit) {
      setUrl(cached.url);
      return;
    }
    void avatarCache.fetchAvatar(acc.accountKey, acc.client, userId).then((next) => {
      if (alive) setUrl(next);
    });
    return () => {
      alive = false;
    };
  }, [acc?.accountKey, userId]);

  return (
    <div class="avatar-wrap">
      {url ? (
        <img class="avatar-img" src={url} alt="" />
      ) : (
        <div class="avatar-initials">{userInitials(name)}</div>
      )}
      <span class={`presence-dot dot-${presence}`} title={presence} />
    </div>
  );
}

export function Sidebar(props: Props) {
  const [tab, setTab] = useState<"buddies" | "channels">("buddies");
  const [serverFilter, setServerFilter] = useState<string | null>(null);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [friendHandle, setFriendHandle] = useState("");
  const [addAccountKey, setAddAccountKey] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);

  useEffect(() => {
    if (props.activeConvKey) {
      setSelectedRowId(props.activeConvKey);
    }
  }, [props.activeConvKey]);

  const visibleAccounts = useMemo(
    () => (serverFilter ? props.accounts.filter((a) => a.accountKey === serverFilter) : props.accounts),
    [props.accounts, serverFilter],
  );

  const { pendingIncoming, filteredIncoming, pendingOutgoing, onlineFriends, offlineFriends } = useMemo(() => {
    const rawFriends: ConsolidatedFriend[] = [];
    const incoming: Array<{ accountKey: string; peerUserId: string; handle: string; serverName: string; tier?: string }> = [];
    const filtered: Array<{ accountKey: string; peerUserId: string; handle: string; serverName: string; tier?: string }> = [];
    const outgoing: Array<{ accountKey: string; peerUserId: string; handle: string; serverName: string }> = [];

    for (const acc of visibleAccounts) {
      for (const f of acc.friends) {
        if (isIncomingPendingStatus(f.status) && f.peer_user_id) {
          const item = {
            accountKey: acc.accountKey,
            peerUserId: f.peer_user_id,
            handle: f.peer_handle,
            serverName: acc.payload.server_name,
            tier: f.intro_trust_tier,
          };
          if (f.is_quarantined) {
            filtered.push(item);
          } else {
            incoming.push(item);
          }
          continue;
        }
        if (f.status === "pending_outgoing" && f.peer_user_id) {
          outgoing.push({
            accountKey: acc.accountKey,
            peerUserId: f.peer_user_id,
            handle: f.peer_handle,
            serverName: acc.payload.server_name,
          });
          continue;
        }
        if (f.status !== "accepted" || !f.peer_user_id) continue;
        const isFed = Boolean(f.peer_domain && f.peer_domain !== acc.payload.home_domain);
        const dm = acc.dms.find((d) => !d.is_group && d.peer_id === f.peer_user_id);
        rawFriends.push({
          id: `${acc.accountKey}::${f.peer_user_id}`,
          accountKey: acc.accountKey,
          peerUserId: f.peer_user_id,
          peerHandle: f.peer_handle,
          displayName: f.display_name || f.peer_handle,
          serverName: acc.payload.server_name,
          presence: isFed && f.presence === null ? "unknown" : toDisplayPresence(f.presence),
          isFederated: isFed,
          dmChannelId: dm?.channel_id,
          unreadCount: dm?.unread_count ?? 0,
        });
      }
    }

    const consumed = new Set<string>();
    const consolidated: ConsolidatedFriend[] = [];
    for (const mc of props.metaContacts) {
      const matches = mc.members
        .map((m) => rawFriends.find((rf) => rf.accountKey === m.accountKey && rf.peerUserId === m.peerUserId))
        .filter((x): x is ConsolidatedFriend => Boolean(x));
      if (matches.length === 0) continue;
      matches.sort((a, b) => PRESENCE_RANK[a.presence] - PRESENCE_RANK[b.presence]);
      const primary = matches[0];
      for (const m of matches) consumed.add(m.id);
      consolidated.push({
        ...primary,
        id: `meta::${mc.id}`,
        displayName: mc.displayName,
        unreadCount: matches.reduce((s, m) => s + m.unreadCount, 0),
        metaContactId: mc.id,
        members: matches.map((m) => ({
          accountKey: m.accountKey,
          peerUserId: m.peerUserId,
          peerHandle: m.peerHandle,
          serverName: m.serverName,
          presence: m.presence,
        })),
      });
    }
    for (const rf of rawFriends) {
      if (!consumed.has(rf.id)) consolidated.push(rf);
    }
    consolidated.sort(
      (a, b) =>
        PRESENCE_RANK[a.presence] - PRESENCE_RANK[b.presence] ||
        a.displayName.localeCompare(b.displayName),
    );

    return {
      pendingIncoming: incoming,
      filteredIncoming: filtered,
      pendingOutgoing: outgoing,
      onlineFriends: consolidated.filter((f) => f.presence !== "offline"),
      offlineFriends: consolidated.filter((f) => f.presence === "offline"),
    };
  }, [visibleAccounts, props.metaContacts]);

  const openFriend = async (f: ConsolidatedFriend, forcePopout = false) => {
    const acc = props.accounts.find((a) => a.accountKey === f.accountKey);
    if (!acc) return;
    let channelId = f.dmChannelId;
    if (!channelId) {
      try {
        const dm = await acc.client.createDm({ peerUserId: f.peerUserId });
        channelId = dm.channel_id;
        await props.onDmCreated(acc.accountKey, dm.channel_id);
        void props.onMarkRead(acc.accountKey, dm.channel_id);
      } catch {
        return;
      }
    }
    setSelectedRowId(f.id);
    props.onOpenConversation(
      {
        accountKey: f.accountKey,
        channelId,
        kind: "dm",
        title: f.displayName,
        serverName: f.serverName,
        peerUserId: f.peerUserId,
        peerHandle: f.peerHandle,
        metaContactId: f.metaContactId,
        isFederated: f.isFederated,
      },
      forcePopout,
    );
  };

  const friendContextItems = (f: ConsolidatedFriend): ContextMenuItem[] => {
    const acc = props.accounts.find((a) => a.accountKey === f.accountKey);
    const dm = acc?.dms.find((d) => d.channel_id === f.dmChannelId);
    const items: ContextMenuItem[] = [
      { label: "Open Chat", onClick: () => void openFriend(f, false) },
      { label: "Pop Out Chat", onClick: () => void openFriend(f, true) },
      { separator: true, label: "" },
      {
        label: "Start Audio Call",
        disabled: !dm,
        onClick: () => dm && props.onStartCall(f.accountKey, dm.dm_id, false, f.displayName),
      },
      {
        label: "Start Video Call",
        disabled: !dm,
        onClick: () => dm && props.onStartCall(f.accountKey, dm.dm_id, true, f.displayName),
      },
      {
        label: "Send File (Encrypted)",
        disabled: !f.dmChannelId,
        onClick: () => f.dmChannelId && props.onSendFile(f.accountKey, f.dmChannelId, false),
      },
      {
        label: "Send Direct (P2P)",
        disabled: !f.dmChannelId,
        onClick: () => f.dmChannelId && props.onSendFile(f.accountKey, f.dmChannelId, true),
      },
      { separator: true, label: "" },
      {
        label: "Verify Safety Fingerprint",
        onClick: () => props.onVerifyFingerprint(f.accountKey, f.peerUserId, f.displayName, f.dmChannelId),
      },
      f.metaContactId
        ? { label: "Split Meta-Contact", onClick: () => props.onSplitMetaContact(f.metaContactId!) }
        : {
            label: "Merge into Meta-Contact…",
            onClick: () =>
              props.onMergeMetaContact({
                accountKey: f.accountKey,
                peerUserId: f.peerUserId,
                handle: f.peerHandle,
                displayName: f.displayName,
              }),
          },
      {
        label: dm?.muted ? "Unmute Conversation" : "Mute Conversation",
        disabled: !f.dmChannelId,
        onClick: () => f.dmChannelId && void props.onToggleMute(f.accountKey, f.dmChannelId, !dm?.muted),
      },
      { separator: true, label: "" },
      { label: "Remove Friend", danger: true, onClick: () => void props.onRemoveFriend(f.accountKey, f.peerUserId) },
      { label: "Block User", danger: true, onClick: () => void props.onBlockUser(f.accountKey, f.peerUserId) },
    ];
    return items;
  };

  const handleAddFriendSubmit = async (e: Event) => {
    e.preventDefault();
    const targetAcc = addAccountKey || props.accounts[0]?.accountKey;
    if (!targetAcc || !friendHandle.trim()) return;
    setAddErr(null);
    try {
      await props.onAddFriend(targetAcc, friendHandle.trim());
      setFriendHandle("");
    } catch (err) {
      setAddErr(String(err));
    }
  };

  const rowClass = (rowId: string, convKey: string | null, extra?: string) => {
    const cls = ["buddy-row"];
    if (convKey && convKey === props.activeConvKey) cls.push("active");
    if (selectedRowId === rowId) cls.push("selected");
    if (extra) cls.push(extra);
    return cls.join(" ");
  };

  return (
    <aside class="sidebar">
      <div class="account-strip">
        <div class="brand-mark brand-mark-flex">
          <span class="brand-dot" />
          Campfire Pager
        </div>
        <button
          class="icon-btn"
          title={props.prefs.layout_mode === "compact" ? "Switch to Full Mode" : "Switch to Compact Pager Mode"}
          aria-label={props.prefs.layout_mode === "compact" ? "Switch to Full Mode" : "Switch to Compact Pager Mode"}
          onClick={() =>
            props.onUpdatePrefs({ layout_mode: props.prefs.layout_mode === "compact" ? "full" : "compact" })
          }
        >
          {props.prefs.layout_mode === "compact" ? <IconFullLayout /> : <IconCompactLayout />}
        </button>
        <button class="icon-btn" title="Add Account / Server" aria-label="Add Account or Server" onClick={props.onOpenAddAccount}>
          <IconPlus />
        </button>
        <button class="icon-btn" title="Preferences" aria-label="Preferences" onClick={props.onOpenPreferences}>
          <IconSettings />
        </button>
      </div>

      <div class="presence-row">
        <PresencePicker
          value={props.prefs.global_presence}
          onChange={(next) => props.onGlobalPresence(next)}
        />
        <div class="server-dots">
          {props.accounts.length > 1 && serverFilter && (
            <button class="server-dot-btn" onClick={() => setServerFilter(null)} title="Show all servers">
              All
            </button>
          )}
          {props.accounts.map((acc) => (
            <button
              key={acc.accountKey}
              class="server-dot-btn"
              title={`${acc.payload.server_name} (${acc.payload.username}): ${acc.connection}${acc.lastError ? ` — ${acc.lastError}` : ""}`}
              onClick={() => setServerFilter(serverFilter === acc.accountKey ? null : acc.accountKey)}
            >
              <span class={`presence-dot dot-${acc.connection}`} />
              <span>{acc.payload.server_name.slice(0, 8)}</span>
            </button>
          ))}
        </div>
      </div>

      <div class="sidebar-tabs">
        <button class={tab === "buddies" ? "tab-btn active" : "tab-btn"} onClick={() => setTab("buddies")}>
          Buddies & DMs
        </button>
        <button class={tab === "channels" ? "tab-btn active" : "tab-btn"} onClick={() => setTab("channels")}>
          Channels
        </button>
      </div>

      <div class="sidebar-scroll">
        {tab === "buddies" && (
          <>
            <div class="section-header">
              <span>Online ({onlineFriends.length})</span>
            </div>
            {onlineFriends.length === 0 && (
              <div class="small muted sidebar-empty-note">
                No buddies online right now.
              </div>
            )}
            {onlineFriends.map((f) => {
              const acc = props.accounts.find((a) => a.accountKey === f.accountKey);
              const convKey = f.dmChannelId ? `${f.accountKey}::${f.dmChannelId}` : null;
              return (
                <button
                  key={f.id}
                  type="button"
                  class={rowClass(f.id, convKey)}
                  onClick={() => setSelectedRowId(f.id)}
                  onDblClick={() => void openFriend(f, props.prefs.double_click_action === "pop_out")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void openFriend(f, props.prefs.double_click_action === "pop_out");
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setSelectedRowId(f.id);
                    props.onContextMenu(e.clientX, e.clientY, friendContextItems(f));
                  }}
                >
                  <AvatarBadge avatarCache={props.avatarCache} acc={acc} userId={f.peerUserId} name={f.displayName} presence={f.presence} />
                  <div class="buddy-meta">
                    <span class="buddy-name">{f.displayName}</span>
                    <span class="buddy-sub">
                      {f.presence === "unknown" ? "Federated (unknown)" : f.peerHandle}
                    </span>
                  </div>
                  {f.unreadCount > 0 && <span class="unread-pill">{f.unreadCount}</span>}
                  <span class="server-pill">
                    {f.metaContactId && f.members ? `${f.members.length} accts` : f.serverName.slice(0, 10)}
                  </span>
                </button>
              );
            })}

            <div class="section-header section-header-spaced">
              <span>Group DMs</span>
              <button class="icon-btn" title="New Group DM" aria-label="New Group DM" onClick={props.onOpenNewGroupDm}>
                <IconPlus size={14} />
              </button>
            </div>
            {visibleAccounts.flatMap((acc) =>
              acc.dms
                .filter((d) => d.is_group)
                .map((dm) => {
                  const convKey = `${acc.accountKey}::${dm.channel_id}`;
                  const title = dm.peer_display_name || `Group (${dm.participants.length})`;
                  const openGroup = (forcePopout = props.prefs.double_click_action === "pop_out") => {
                    setSelectedRowId(convKey);
                    props.onOpenConversation(
                      {
                        accountKey: acc.accountKey,
                        channelId: dm.channel_id,
                        kind: "group_dm",
                        title,
                        serverName: acc.payload.server_name,
                      },
                      forcePopout,
                    );
                  };
                  return (
                    <button
                      key={convKey}
                      type="button"
                      class={rowClass(convKey, convKey)}
                      onClick={() => setSelectedRowId(convKey)}
                      onDblClick={() => openGroup()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          openGroup();
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setSelectedRowId(convKey);
                        props.onContextMenu(e.clientX, e.clientY, [
                          { label: "Open Chat", onClick: () => openGroup(false) },
                          { label: "Pop Out Chat", onClick: () => openGroup(true) },
                          { separator: true, label: "" },
                          { label: "Start Audio Call", onClick: () => props.onStartCall(acc.accountKey, dm.dm_id, false, title) },
                          { label: "Start Video Call", onClick: () => props.onStartCall(acc.accountKey, dm.dm_id, true, title) },
                          { label: "Send File (Encrypted)", onClick: () => props.onSendFile(acc.accountKey, dm.channel_id, false) },
                          { label: dm.muted ? "Unmute" : "Mute", onClick: () => void props.onToggleMute(acc.accountKey, dm.channel_id, !dm.muted) },
                          { separator: true, label: "" },
                          { label: "Leave Group", danger: true, onClick: () => void props.onLeaveGroupDm(acc.accountKey, dm.dm_id) },
                        ]);
                      }}
                    >
                      <div class="avatar-initials">G</div>
                      <div class="buddy-meta">
                        <span class="buddy-name">{title}</span>
                        <span class="buddy-sub">{dm.participants.length} members</span>
                      </div>
                      {dm.unread_count > 0 && <span class="unread-pill">{dm.unread_count}</span>}
                      <span class="server-pill">{acc.payload.server_name.slice(0, 10)}</span>
                    </button>
                  );
                }),
            )}

            {(pendingIncoming.length > 0 || pendingOutgoing.length > 0) && (
              <>
                <div class="section-header section-header-spaced">
                  <span>Pending ({pendingIncoming.length + pendingOutgoing.length})</span>
                </div>
                {pendingIncoming.map((p) => (
                  <div class="buddy-row" key={`in-${p.accountKey}-${p.peerUserId}`}>
                    <div class="buddy-meta">
                      <span class="buddy-name">{p.handle}</span>
                      <span class="buddy-sub">Incoming · {p.serverName}</span>
                    </div>
                    <button class="btn btn-primary" aria-label={`Accept ${p.handle}`} onClick={() => void props.onAcceptFriend(p.accountKey, p.peerUserId)}>
                      <IconCheck size={14} />
                    </button>
                    <button class="btn" aria-label={`Decline ${p.handle}`} onClick={() => void props.onRemoveFriend(p.accountKey, p.peerUserId)}>
                      <IconClose size={14} />
                    </button>
                  </div>
                ))}
                {pendingOutgoing.map((p) => (
                  <div class="buddy-row" key={`out-${p.accountKey}-${p.peerUserId}`}>
                    <div class="buddy-meta">
                      <span class="buddy-name">{p.handle}</span>
                      <span class="buddy-sub">Outgoing · {p.serverName}</span>
                    </div>
                    <button class="btn" onClick={() => void props.onRemoveFriend(p.accountKey, p.peerUserId)}>
                      Cancel
                    </button>
                  </div>
                ))}
              </>
            )}

            {filteredIncoming.length > 0 && (
              <details class="filtered-requests-group">
                <summary class="section-header section-header-spaced">
                  <span>Filtered Requests ({filteredIncoming.length})</span>
                </summary>
                <div class="small muted sidebar-empty-note">
                  Muted cold requests from unpeered servers (no remote avatar fetches until accepted).
                </div>
                {filteredIncoming.map((p) => (
                  <div class="buddy-row" key={`flt-${p.accountKey}-${p.peerUserId}`}>
                    <div class="avatar-initials">{userInitials(p.handle)}</div>
                    <div class="buddy-meta">
                      <span class="buddy-name">{p.handle}</span>
                      <span class="buddy-sub">{formatIntroTrustTier(p.tier)} · {p.serverName}</span>
                    </div>
                    <button
                      class="btn btn-primary"
                      aria-label={`Accept ${p.handle}`}
                      onClick={() => void props.onAcceptFriend(p.accountKey, p.peerUserId)}
                    >
                      <IconCheck size={14} />
                    </button>
                    <button
                      class="btn"
                      aria-label={`Decline ${p.handle}`}
                      onClick={() => void props.onRemoveFriend(p.accountKey, p.peerUserId)}
                    >
                      <IconClose size={14} />
                    </button>
                    <button
                      class="btn"
                      title="Block & Flag Spam"
                      aria-label={`Block and flag ${p.handle} as spam`}
                      onClick={() => void props.onBlockUser(p.accountKey, p.peerUserId, { reportSpam: true })}
                    >
                      Spam
                    </button>
                  </div>
                ))}
              </details>
            )}

            <div class="section-header section-header-spaced">
              <button
                class="section-toggle"
                onClick={() => props.onUpdatePrefs({ collapse_offline_group: !props.prefs.collapse_offline_group })}
              >
                {props.prefs.collapse_offline_group ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}
                <span>Offline ({offlineFriends.length})</span>
              </button>
            </div>
            {!props.prefs.collapse_offline_group &&
              offlineFriends.map((f) => {
                const acc = props.accounts.find((a) => a.accountKey === f.accountKey);
                const convKey = f.dmChannelId ? `${f.accountKey}::${f.dmChannelId}` : null;
                return (
                  <button
                    key={f.id}
                    type="button"
                    class={rowClass(f.id, convKey, "buddy-offline")}
                    onClick={() => setSelectedRowId(f.id)}
                    onDblClick={() => void openFriend(f, props.prefs.double_click_action === "pop_out")}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void openFriend(f, props.prefs.double_click_action === "pop_out");
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedRowId(f.id);
                      props.onContextMenu(e.clientX, e.clientY, friendContextItems(f));
                    }}
                  >
                    <AvatarBadge avatarCache={props.avatarCache} acc={acc} userId={f.peerUserId} name={f.displayName} presence="offline" />
                    <div class="buddy-meta">
                      <span class="buddy-name">{f.displayName}</span>
                      <span class="buddy-sub">{f.peerHandle}</span>
                    </div>
                    {f.unreadCount > 0 && <span class="unread-pill">{f.unreadCount}</span>}
                    <span class="server-pill">{f.serverName.slice(0, 10)}</span>
                  </button>
                );
              })}
          </>
        )}

        {tab === "channels" &&
          visibleAccounts.map((acc) => {
            const textChannels = acc.channels.filter(
              (c) => c.type !== "video" && c.type !== "voice" && c.type !== "campfire",
            );
            const videoChannels = acc.channels.filter((c) => c.type === "video" || c.type === "voice");
            const campfireChannels = acc.channels.filter((c) => c.type === "campfire");
            const renderChannelRow = (ch: (typeof acc.channels)[number], icon: "hash" | "video" | "flame") => {
              const rs = acc.readStates.get(ch.id);
              const convKey = `${acc.accountKey}::${ch.id}`;
              const displayTitle = icon === "hash" ? `#${ch.name}` : ch.name;
              const openChan = (forcePopout = props.prefs.double_click_action === "pop_out") => {
                setSelectedRowId(convKey);
                props.onOpenConversation(
                  {
                    accountKey: acc.accountKey,
                    channelId: ch.id,
                    kind: "channel",
                    title: displayTitle,
                    serverName: acc.payload.server_name,
                    channelKind: ch.type,
                  },
                  forcePopout,
                );
              };
              const occupants = icon === "video" ? (acc.channelOccupants.get(ch.id) ?? []) : [];
              return (
                <div key={ch.id}>
                  <button
                    type="button"
                    class={rowClass(convKey, convKey)}
                    onClick={() => setSelectedRowId(convKey)}
                    onDblClick={() => openChan()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        openChan();
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedRowId(convKey);
                      props.onContextMenu(e.clientX, e.clientY, [
                        { label: "Open Channel", onClick: () => openChan(false) },
                        { label: "Pop Out Chat", onClick: () => openChan(true) },
                        {
                          label: rs?.muted ? "Unmute Channel" : "Mute Channel",
                          onClick: () => void props.onToggleMute(acc.accountKey, ch.id, !rs?.muted),
                        },
                        {
                          label: "Mark as Read",
                          onClick: () => void props.onMarkRead(acc.accountKey, ch.id),
                        },
                      ]);
                    }}
                  >
                    <span class="muted inline-icon-label">
                      {icon === "video" ? (
                        <IconVideo size={14} />
                      ) : icon === "flame" ? (
                        <IconFlame size={14} />
                      ) : (
                        <IconHash size={14} />
                      )}
                    </span>
                    <div class="buddy-meta">
                      <span class="buddy-name">{ch.name}</span>
                    </div>
                    {rs?.muted && (
                      <span class="small muted inline-icon-label" title="Muted">
                        <IconVolumeOff size={14} />
                      </span>
                    )}
                    {rs && !rs.muted && rs.unread_count > 0 && (
                      <span class="unread-pill">{rs.unread_count}</span>
                    )}
                  </button>
                  {icon === "video" && occupants.length > 0 && (
                    <div class="video-channel-occupants" role="list" aria-label={`Active in ${ch.name}`}>
                      {occupants.map((occ) => (
                        <div key={occ.userId} class="video-channel-occupant" role="listitem">
                          <span class="video-channel-occupant-dot" aria-hidden="true" />
                          <span>{occ.name || "Member"}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            };
            return (
              <div key={acc.accountKey} class="channel-group">
                <div class="section-header">
                  <span>{acc.payload.server_name} ({acc.payload.username})</span>
                </div>
                {textChannels.length > 0 && (
                  <>
                    <div class="channel-sub-header">Text Channels ({textChannels.length})</div>
                    {textChannels.map((ch) => renderChannelRow(ch, "hash"))}
                  </>
                )}
                {videoChannels.length > 0 && (
                  <>
                    <div class="channel-sub-header">Video Channels ({videoChannels.length})</div>
                    {videoChannels.map((ch) => renderChannelRow(ch, "video"))}
                  </>
                )}
                {campfireChannels.length > 0 && (
                  <>
                    <div class="channel-sub-header">Campfires ({campfireChannels.length})</div>
                    {campfireChannels.map((ch) => renderChannelRow(ch, "flame"))}
                  </>
                )}
              </div>
            );
          })}
      </div>

      {props.accounts.length > 0 && (
        <form class="sidebar-footer" onSubmit={(e) => void handleAddFriendSubmit(e)}>
          {props.accounts.length > 1 && (
            <select
              class="presence-select"
              value={addAccountKey || props.accounts[0]?.accountKey}
              onChange={(e) => setAddAccountKey((e.target as HTMLSelectElement).value)}
              aria-label="Account for friend request"
            >
              {props.accounts.map((a) => (
                <option key={a.accountKey} value={a.accountKey}>
                  {a.payload.username} @ {a.payload.server_name}
                </option>
              ))}
            </select>
          )}
          <div class="inline-add">
            <input
              type="text"
              value={friendHandle}
              onInput={(e) => setFriendHandle((e.target as HTMLInputElement).value)}
              placeholder="Handle or campfire://contact/..."
            />
            <button class="btn" type="submit">
              Add
            </button>
          </div>
          {addErr && <div class="small text-danger">{addErr}</div>}
        </form>
      )}
    </aside>
  );
}
