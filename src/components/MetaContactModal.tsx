import { useState } from "preact/hooks";
import type { AccountRuntimeState } from "../services/accountManager";
import type { MetaContact } from "../types";
import { useEscapeKey } from "../utils/modal";

interface SeedFriend {
  accountKey: string;
  peerUserId: string;
  handle: string;
  displayName: string;
}

interface Props {
  seed: SeedFriend;
  accounts: AccountRuntimeState[];
  onSave: (contact: MetaContact) => void;
  onClose: () => void;
}

export function MetaContactModal({ seed, accounts, onSave, onClose }: Props) {
  const [name, setName] = useState(seed.displayName);
  const [selected, setSelected] = useState<string[]>([`${seed.accountKey}::${seed.peerUserId}`]);
  useEscapeKey(onClose);

  const candidates: SeedFriend[] = [];
  for (const acc of accounts) {
    for (const f of acc.friends) {
      if (f.status !== "accepted" || !f.peer_user_id) continue;
      candidates.push({
        accountKey: acc.accountKey,
        peerUserId: f.peer_user_id,
        handle: f.peer_handle,
        displayName: f.display_name || f.peer_handle,
      });
    }
  }

  const toggle = (key: string) => {
    setSelected((prev) => (prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]));
  };

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    const members = candidates
      .filter((c) => selected.includes(`${c.accountKey}::${c.peerUserId}`))
      .map((c) => ({ accountKey: c.accountKey, peerUserId: c.peerUserId, handle: c.handle }));
    if (members.length < 2) return;
    onSave({
      id: crypto.randomUUID(),
      displayName: name.trim() || seed.displayName,
      members,
    });
    onClose();
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Merge into Local Meta-Contact"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form class="panel-card modal-card" onSubmit={handleSubmit}>
        <div class="modal-header">
          <h2 class="panel-title">Merge into Local Meta-Contact</h2>
          <button class="icon-btn" type="button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p class="small muted">
          Groups duplicate friends across servers locally in your encrypted keystore. No server metadata is shared.
        </p>
        <label class="field">
          <span>Display Name</span>
          <input type="text" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required />
        </label>
        <div class="stack scroll-list">
          {candidates.map((c) => {
            const k = `${c.accountKey}::${c.peerUserId}`;
            return (
              <label class="checkbox-row" key={k}>
                <input type="checkbox" checked={selected.includes(k)} onChange={() => toggle(k)} />
                <span>
                  {c.displayName} <span class="small muted">({c.handle})</span>
                </span>
              </label>
            );
          })}
        </div>
        <div class="row-end">
          <button class="btn" type="button" onClick={onClose}>Cancel</button>
          <button class="btn btn-primary" type="submit" disabled={selected.length < 2}>
            Merge ({selected.length})
          </button>
        </div>
      </form>
    </div>
  );
}
