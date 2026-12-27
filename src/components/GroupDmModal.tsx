import { useState } from "preact/hooks";
import { b64Encode, utf8Encode, type DmThread } from "@campfire/sdk/browser";
import type { AccountRuntimeState } from "../services/accountManager";
import { useEscapeKey } from "../utils/modal";

interface Props {
  accounts: AccountRuntimeState[];
  existingDm?: { accountKey: string; dm: DmThread } | null;
  onEnsureChannelCek: (accountKey: string, channelId: string, isDm: boolean) => Promise<{ epoch: number; cek: Uint8Array }>;
  onPersistAccount: (accountKey: string) => Promise<void>;
  onDone: () => void;
  onClose: () => void;
}

export function GroupDmModal({ accounts, existingDm, onEnsureChannelCek, onPersistAccount, onDone, onClose }: Props) {
  const [accountKey, setAccountKey] = useState(existingDm?.accountKey ?? accounts[0]?.accountKey ?? "");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEscapeKey(onClose);

  const acc = accounts.find((a) => a.accountKey === accountKey);
  const friends = acc?.friends.filter((f) => f.status === "accepted" && f.peer_user_id) ?? [];

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleCreate = async (e: Event) => {
    e.preventDefault();
    if (!acc || selectedIds.length < 2) {
      setError("Select at least 2 friends for a Group DM.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const dm = await acc.client.createGroupDm(selectedIds);
      const { cek } = await onEnsureChannelCek(acc.accountKey, dm.channel_id, true);
      if (groupName.trim()) {
        const nonce = await acc.client.crypto.randomBytes(12);
        const ct = await acc.client.crypto.aeadEncrypt(
          cek,
          nonce,
          utf8Encode(groupName.trim()),
          utf8Encode(`campfire-dm-name-v1|${dm.dm_id}`),
        );
        await acc.client.updateGroupDmName(dm.dm_id, b64Encode(ct), b64Encode(nonce)).catch(() => {});
      }
      onDone();
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async () => {
    if (!acc || !existingDm || !groupName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const latest = await onEnsureChannelCek(acc.accountKey, existingDm.dm.channel_id, true);
      const nonce = await acc.client.crypto.randomBytes(12);
      const ct = await acc.client.crypto.aeadEncrypt(
        latest.cek,
        nonce,
        utf8Encode(groupName.trim()),
        utf8Encode(`campfire-dm-name-v1|${existingDm.dm.dm_id}`),
      );
      await acc.client.updateGroupDmName(existingDm.dm.dm_id, b64Encode(ct), b64Encode(nonce));
      onDone();
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddMember = async (userId: string) => {
    if (!acc || !existingDm) return;
    try {
      await acc.client.addGroupDmMember(existingDm.dm.dm_id, userId);
      const latest = acc.client.getLatestChannelCek(existingDm.dm.channel_id);
      if (latest) {
        await acc.client
          .wrapAndUploadCek(existingDm.dm.channel_id, latest.epoch, { cek: latest.cek, isDm: true })
          .catch(() => {});
        await onPersistAccount(acc.accountKey);
      }
      onDone();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleRemoveMember = async (userId: string) => {
    if (!acc || !existingDm) return;
    try {
      await acc.client.removeGroupDmMember(existingDm.dm.dm_id, userId);
      const latest = acc.client.getLatestChannelCek(existingDm.dm.channel_id);
      const nextEpoch = Math.max(latest?.epoch ?? 0, existingDm.dm.current_key_epoch || 1) + 1;
      try {
        await acc.client.createEpoch(existingDm.dm.channel_id, nextEpoch, "group_dm_member_removed");
        await acc.client.wrapAndUploadCek(existingDm.dm.channel_id, nextEpoch, { isDm: true });
        await onPersistAccount(acc.accountKey);
      } catch {
        // another member may rotate concurrently
      }
      onDone();
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={existingDm ? "Manage Group DM" : "New Group DM"}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="panel-card modal-card">
        <div class="modal-header">
          <h2 class="panel-title">{existingDm ? "Manage Group DM" : "New Group DM"}</h2>
          <button class="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <div class="alert alert-danger">{error}</div>}

        {existingDm ? (
          <div class="stack">
            <div class="inline-add">
              <input
                type="text"
                placeholder="New encrypted group name…"
                value={groupName}
                onInput={(e) => setGroupName((e.target as HTMLInputElement).value)}
              />
              <button class="btn btn-primary" disabled={busy} onClick={() => void handleRename()}>
                Rename
              </button>
            </div>
            <div class="tofu-title">Members ({existingDm.dm.participants.length})</div>
            {existingDm.dm.participants.map((p) => (
              <div class="row-between" key={p.id}>
                <span class="small">{p.display_name || p.handle}</span>
                {p.id !== acc?.payload.user_id && (
                  <button class="btn btn-danger" onClick={() => void handleRemoveMember(p.id)}>Remove</button>
                )}
              </div>
            ))}
            <div class="tofu-title">Add Friend</div>
            {friends
              .filter((f) => !existingDm.dm.participants.some((p) => p.id === f.peer_user_id))
              .map((f) => (
                <div class="row-between" key={f.peer_user_id!}>
                  <span class="small">{f.display_name || f.peer_handle}</span>
                  <button class="btn" onClick={() => void handleAddMember(f.peer_user_id!)}>Add</button>
                </div>
              ))}
          </div>
        ) : (
          <form class="stack" onSubmit={(e) => void handleCreate(e)}>
            {accounts.length > 1 && (
              <label class="field">
                <span>Server / Account</span>
                <select
                  value={accountKey}
                  onChange={(e) => {
                    setAccountKey((e.target as HTMLSelectElement).value);
                    setSelectedIds([]);
                  }}
                >
                  {accounts.map((a) => (
                    <option key={a.accountKey} value={a.accountKey}>
                      {a.payload.server_name} ({a.payload.username})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label class="field">
              <span>Group Name (optional, encrypted)</span>
              <input
                type="text"
                value={groupName}
                onInput={(e) => setGroupName((e.target as HTMLInputElement).value)}
                placeholder="Weekend Crew"
              />
            </label>
            <div class="tofu-title">Select Friends (2+)</div>
            <div class="stack scroll-list">
              {friends.map((f) => (
                <label class="checkbox-row" key={f.peer_user_id!}>
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(f.peer_user_id!)}
                    onChange={() => toggleId(f.peer_user_id!)}
                  />
                  <span>{f.display_name || f.peer_handle}</span>
                </label>
              ))}
            </div>
            <div class="row-end">
              <button class="btn" type="button" onClick={onClose}>Cancel</button>
              <button class="btn btn-primary" type="submit" disabled={busy}>Create Group</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
