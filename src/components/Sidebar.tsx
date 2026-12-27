import { useEffect, useState } from "preact/hooks";
import type { PresenceStatus } from "@campfire/sdk/browser";
import { userInitials, type AvatarCache } from "../services/avatarCache";
import type { AccountRuntimeState } from "../services/accountManager";
import type { ConversationRef, DisplayPresence, MetaContact, PagerPreferences } from "../types";
import type { ContextMenuItem } from "./ContextMenu";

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
  onBlockUser: (accountKey: string, peerUserId: string) => Promise<void>;
  onToggleMute: (accountKey: string, channelId: string, muted: boolean) => Promise<void>;
  onMarkRead: (accountKey: string, channelId: string) => Promise<void>;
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
    const cached = avatarCache.getCached(acc.accountKey, userId);
    if (cached) {
      setUrl(cached);
      return;
    }
    void avatarCache.fetchAvatar(acc.accountKey, acc.client, userId).then((next) => {
      if (alive && next) setUrl(next);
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
  const [friendHandle, setFriendHandle] = useState("");
  const [addAccountKey, setAddAccountKey] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);

  const visibleAccounts = serverFilter
    ? props.accounts.filter((a) => a.accountKey === serverFilter)
    : props.accounts;

  // Build consolidated friend list + meta-contact grouping
  const rawFriends: ConsolidatedFriend[] = [];
  const pendingIncoming: Array<{ accountKey: string; peerUserId: string; handle: string; serverName: string }> = [];
  const pendingOutgoing: Array<{ accountKey: string; peerUserId: string; handle: string; serverName: string }> = [];

  for (const acc of visibleAccounts) {
    for (const f of acc.friends) {
      if (f.status === "pending_incoming" && f.peer_user_id) {
        pendingIncoming.push({
          accountKey: acc.accountKey,
          peerUserId: f.peer_user_id,
          handle: f.peer_handle,
          serverName: acc.payload.server_name,
        });
        continue;
      }
      if (f.status === "pending_outgoing" && f.peer_user_id) {
        pendingOutgoing.push({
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

  // Apply Pidgin-style local meta-contacts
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

  const onlineFriends = consolidated.filter((f) => f.presence !== "offline");
  const offlineFriends = consolidated.filter((f) => f.presence === "offline");

  const openFriend = async (f: ConsolidatedFriend, forcePopout = false) => {
    const acc = props.accounts.find((a) => a.accountKey === f.accountKey);
    if (!acc) return;
    let channelId = f.dmChannelId;
    if (!channelId) {
      try {
        const dm = await acc.client.createDm({ peerUserId: f.peerUserId });
        channelId = dm.channel_id;
        void props.onMarkRead(acc.accountKey, dm.channel_id);
        await acc.client.fetchAndUnwrapEnvelopes(dm.channel_id, 1).catch(() => 0);
      } catch {
        return;
      }
    }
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

  return (
    <aside class="sidebar">
      <div class="account-strip">
        <div class="brand-mark" style={{ flex: 1 }}>
          <span class="brand-dot" />
          Campfire Pager
        </div>
        <button class="icon-btn" title="Add Account / Server" onClick={props.onOpenAddAccount}>
          +
        </button>
        <button class="icon-btn" title="Preferences" onClick={props.onOpenPreferences}>
          ⚙
        </button>
      </div>

      <div class="presence-row">
        <select
          class="presence-select"
          value={props.prefs.global_presence}
          onChange={(e) => props.onGlobalPresence((e.target as HTMLSelectElement).value as PresenceStatus)}
          aria-label="Global Presence"
        >
          <option value="online">● Online</option>
          <option value="idle">● Idle</option>
          <option value="dnd">● DND</option>
        </select>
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
              <div class="small muted" style={{ padding: "4px 8px" }}>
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
                  class={convKey && convKey === props.activeConvKey ? "buddy-row active" : "buddy-row"}
                  onDblClick={() => void openFriend(f, props.prefs.double_click_action === "pop_out")}
                  onContextMenu={(e) => {
                    e.preventDefault();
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

            <div class="section-header" style={{ marginTop: "8px" }}>
              <span>Group DMs</span>
              <button class="icon-btn" title="New Group DM" onClick={props.onOpenNewGroupDm}>
                +
              </button>
            </div>
            {visibleAccounts.flatMap((acc) =>
              acc.dms
                .filter((d) => d.is_group)
                .map((dm) => {
                  const convKey = `${acc.accountKey}::${dm.channel_id}`;
                  const title = dm.peer_display_name || `Group (${dm.participants.length})`;
                  return (
                    <button
                      key={convKey}
                      type="button"
                      class={convKey === props.activeConvKey ? "buddy-row active" : "buddy-row"}
                      onDblClick={() =>
                        props.onOpenConversation(
                          {
                            accountKey: acc.accountKey,
                            channelId: dm.channel_id,
                            kind: "group_dm",
                            title,
                            serverName: acc.payload.server_name,
                          },
                          props.prefs.double_click_action === "pop_out",
                        )
                      }
                      onContextMenu={(e) => {
                        e.preventDefault();
                        props.onContextMenu(e.clientX, e.clientY, [
                          {
                            label: "Open Chat",
                            onClick: () =>
                              props.onOpenConversation({
                                accountKey: acc.accountKey,
                                channelId: dm.channel_id,
                                kind: "group_dm",
                                title,
                                serverName: acc.payload.server_name,
                              }),
                          },
                          {
                            label: "Pop Out Chat",
                            onClick: () =>
                              props.onOpenConversation(
                                {
                                  accountKey: acc.accountKey,
                                  channelId: dm.channel_id,
                                  kind: "group_dm",
                                  title,
                                  serverName: acc.payload.server_name,
                                },
                                true,
                              ),
                          },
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
                <div class="section-header" style={{ marginTop: "8px" }}>
                  <span>Pending ({pendingIncoming.length + pendingOutgoing.length})</span>
                </div>
                {pendingIncoming.map((p) => (
                  <div class="buddy-row" key={`in-${p.accountKey}-${p.peerUserId}`}>
                    <div class="buddy-meta">
                      <span class="buddy-name">{p.handle}</span>
                      <span class="buddy-sub">Incoming · {p.serverName}</span>
                    </div>
                    <button class="btn btn-primary" onClick={() => void props.onAcceptFriend(p.accountKey, p.peerUserId)}>
                      ✓
                    </button>
                    <button class="btn" onClick={() => void props.onRemoveFriend(p.accountKey, p.peerUserId)}>
                      ×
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

            <div class="section-header" style={{ marginTop: "8px" }}>
              <button
                class="section-toggle"
                onClick={() => props.onUpdatePrefs({ collapse_offline_group: !props.prefs.collapse_offline_group })}
              >
                <span>{props.prefs.collapse_offline_group ? "▸" : "▾"}</span>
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
                    class={convKey && convKey === props.activeConvKey ? "buddy-row active" : "buddy-row"}
                    style={{ opacity: 0.72 }}
                    onDblClick={() => void openFriend(f, props.prefs.double_click_action === "pop_out")}
                    onContextMenu={(e) => {
                      e.preventDefault();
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
            const textChannels = acc.channels.filter((c) => c.type === "text");
            return (
              <div key={acc.accountKey} style={{ marginBottom: "8px" }}>
                <div class="section-header">
                  <span>{acc.payload.server_name} ({acc.payload.username})</span>
                </div>
                {textChannels.map((ch) => {
                  const rs = acc.readStates.get(ch.id);
                  const convKey = `${acc.accountKey}::${ch.id}`;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      class={convKey === props.activeConvKey ? "buddy-row active" : "buddy-row"}
                      onDblClick={() =>
                        props.onOpenConversation(
                          {
                            accountKey: acc.accountKey,
                            channelId: ch.id,
                            kind: "channel",
                            title: `#${ch.name}`,
                            serverName: acc.payload.server_name,
                          },
                          props.prefs.double_click_action === "pop_out",
                        )
                      }
                      onContextMenu={(e) => {
                        e.preventDefault();
                        props.onContextMenu(e.clientX, e.clientY, [
                          {
                            label: "Open Channel",
                            onClick: () =>
                              props.onOpenConversation({
                                accountKey: acc.accountKey,
                                channelId: ch.id,
                                kind: "channel",
                                title: `#${ch.name}`,
                                serverName: acc.payload.server_name,
                              }),
                          },
                          {
                            label: "Pop Out Chat",
                            onClick: () =>
                              props.onOpenConversation(
                                {
                                  accountKey: acc.accountKey,
                                  channelId: ch.id,
                                  kind: "channel",
                                  title: `#${ch.name}`,
                                  serverName: acc.payload.server_name,
                                },
                                true,
                              ),
                          },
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
                      <span class="muted">#</span>
                      <div class="buddy-meta">
                        <span class="buddy-name">{ch.name}</span>
                      </div>
                      {rs?.muted && <span class="small muted">🔇</span>}
                      {rs && !rs.muted && rs.unread_count > 0 && (
                        <span class="unread-pill">{rs.unread_count}</span>
                      )}
                    </button>
                  );
                })}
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
              placeholder="Add friend (user or user@domain)"
            />
            <button class="btn" type="submit">
              Add
            </button>
          </div>
          {addErr && <div class="small" style={{ color: "var(--danger)" }}>{addErr}</div>}
        </form>
      )}
    </aside>
  );
}
