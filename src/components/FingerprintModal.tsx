import { useEffect, useState } from "preact/hooks";
import type { AccountRuntimeState } from "../services/accountManager";
import { useEscapeKey } from "../utils/modal";

interface Props {
  acc: AccountRuntimeState;
  peerUserId: string;
  peerName: string;
  channelId?: string;
  onClose: () => void;
}

export function FingerprintModal({ acc, peerUserId, peerName, channelId, onClose }: Props) {
  const [devices, setDevices] = useState<Array<{ deviceId: string; fp: string; isBot: boolean }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEscapeKey(onClose);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const dm = acc.dms.find((d) => d.channel_id === channelId || d.peer_id === peerUserId);
        const keys = dm
          ? await acc.client.getDmKeys(dm.dm_id, true)
          : channelId
            ? await acc.client.getChannelKeys(channelId, true)
            : [];
        if (!alive) return;
        const matched = keys
          .filter((k) => k.user_id === peerUserId)
          .map((k) => ({ deviceId: k.device_id, fp: k.fingerprint_sha384, isBot: Boolean(k.is_bot) }));
        setDevices(matched);
      } catch (err) {
        if (alive) setError(String(err));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [acc, peerUserId, channelId]);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Safety Fingerprint — ${peerName}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="panel-card modal-card">
        <div class="modal-header">
          <div>
            <h2 class="panel-title">Safety Fingerprint — {peerName}</h2>
            <p class="small muted">Compare these SHA-384 Hybrid PQ fingerprints out-of-band with {peerName}.</p>
          </div>
          <button class="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <div class="alert alert-danger">{error}</div>}
        {loading && <div class="small muted">Verifying device keys…</div>}
        {!loading && devices.length === 0 && !error && (
          <div class="small muted">Open a DM with {peerName} first to load their device keys.</div>
        )}
        {devices.map((d) => (
          <div class="tofu-card" key={d.deviceId}>
            <div class="small muted">
              Device <code>{d.deviceId.slice(0, 12)}…</code> {d.isBot ? "(Bot)" : ""}
            </div>
            <div class="fingerprint-box">{d.fp}</div>
          </div>
        ))}
        <div class="row-end">
          <button class="btn btn-primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
