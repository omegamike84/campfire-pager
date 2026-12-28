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

export function formatSafetyCode(hexFp: string): string {
  const clean = hexFp.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    chunks.push(clean.slice(i, i + 4));
  }
  return chunks.join(" ");
}

export function FingerprintModal({ acc, peerUserId, peerName, channelId, onClose }: Props) {
  const [devices, setDevices] = useState<Array<{ deviceId: string; fp: string; isBot: boolean }>>([]);
  const [localFp, setLocalFp] = useState<string>("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEscapeKey(onClose);

  const copyCode = (id: string, raw: string) => {
    void navigator.clipboard?.writeText(formatSafetyCode(raw)).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
    }).catch(() => {});
  };

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        if (acc.client.sigKeypair?.publicKey) {
          const fpBytes = await acc.client.crypto.sigFingerprintSha384(acc.client.sigKeypair.publicKey);
          const hex = Array.from(fpBytes, (b) => b.toString(16).padStart(2, "0")).join("");
          if (alive) setLocalFp(hex);
        }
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
        if (alive) setError(err instanceof Error ? err.message : "Could not load device safety codes.");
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
      aria-label={`Safety Code — ${peerName}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="panel-card modal-card">
        <div class="modal-header">
          <div>
            <h2 class="panel-title">Verify Safety Code — {peerName}</h2>
            <p class="small muted">Compare these 96-character safety codes directly (in person, by phone, or on another app) with {peerName} to confirm no one is intercepting your chat.</p>
          </div>
          <button class="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </div>
        {error && <div class="alert alert-danger">{error}</div>}
        {loading && <div class="small muted">Checking device keys…</div>}
        {!loading && devices.length === 0 && !error && (
          <div class="small muted">Open a DM with {peerName} first to load their device safety codes.</div>
        )}
        {devices.map((d) => (
          <div class="tofu-card" key={d.deviceId}>
            <div class="row-between">
              <div class="small muted">
                {peerName}&apos;s device <code>{d.deviceId.slice(0, 12)}…</code> {d.isBot ? "(Bot)" : ""}
              </div>
              <button
                class="btn"
                type="button"
                aria-label={`Copy safety code for ${peerName}'s device ${d.deviceId.slice(0, 12)}`}
                onClick={() => copyCode(d.deviceId, d.fp)}
              >
                {copiedId === d.deviceId ? "Copied" : "Copy"}
              </button>
            </div>
            <div class="fingerprint-box">{formatSafetyCode(d.fp)}</div>
          </div>
        ))}
        {localFp && (
          <div class="tofu-card">
            <div class="row-between">
              <div class="small muted">
                Your device <code>{acc.payload.device_id.slice(0, 12)}…</code>
              </div>
              <button
                class="btn"
                type="button"
                aria-label={`Copy safety code for your device ${acc.payload.device_id.slice(0, 12)}`}
                onClick={() => copyCode("self", localFp)}
              >
                {copiedId === "self" ? "Copied" : "Copy"}
              </button>
            </div>
            <div class="fingerprint-box">{formatSafetyCode(localFp)}</div>
          </div>
        )}
        <div class="row-end">
          <button class="btn btn-primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
