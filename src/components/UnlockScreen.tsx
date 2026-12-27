import { useState } from "preact/hooks";
import { storeSetupPassphrase, storeUnlockPassphrase } from "../sdk/storeClient";
import type { KeystoreStatus } from "../types";

interface Props {
  status: KeystoreStatus;
  onUnlocked: (status: KeystoreStatus) => void;
}

export function UnlockScreen({ status, onUnlocked }: Props) {
  const isSetup = !status.initialized || (status.mode === "os_keyring" && !status.keyring_available);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    if (isSetup) {
      if (passphrase.length < 8) {
        setError("Passphrase must be at least 8 characters.");
        return;
      }
      if (passphrase !== confirm) {
        setError("Passphrases do not match.");
        return;
      }
    }
    setBusy(true);
    try {
      const next = isSetup
        ? await storeSetupPassphrase(passphrase)
        : await storeUnlockPassphrase(passphrase);
      setPassphrase("");
      setConfirm("");
      onUnlocked(next);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="unlock-backdrop">
      <form class="panel-card unlock-card" onSubmit={handleSubmit}>
        <div class="unlock-brand">Campfire Pager</div>
        <h2 class="panel-title">
          {isSetup ? "Create Local Master Passphrase" : "Unlock Multi-Account Keystore"}
        </h2>
        <p class="muted small">
          {isSetup
            ? status.keyring_available
              ? "Encrypt your local PQ device keys, tokens, and rolling message cache with Argon2id + AES-256-GCM."
              : "No OS keyring daemon detected. Create a local master passphrase to encrypt your accounts and messages safely on disk."
            : "Enter your local master passphrase to unlock your saved Campfire accounts."}
        </p>
        {status.auto_unlock_error && (
          <div class="alert alert-warning">{status.auto_unlock_error}</div>
        )}
        {error && <div class="alert alert-danger">{error}</div>}
        <label class="field">
          <span>Master Passphrase</span>
          <input
            type="password"
            value={passphrase}
            onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)}
            placeholder="At least 8 characters"
            autoFocus
            required
          />
        </label>
        {isSetup && (
          <label class="field">
            <span>Confirm Passphrase</span>
            <input
              type="password"
              value={confirm}
              onInput={(e) => setConfirm((e.target as HTMLInputElement).value)}
              placeholder="Re-enter passphrase"
              required
            />
          </label>
        )}
        <button class="btn btn-primary" type="submit" disabled={busy}>
          {busy ? "Deriving key (Argon2id)…" : isSetup ? "Set Up & Unlock" : "Unlock"}
        </button>
      </form>
    </div>
  );
}
