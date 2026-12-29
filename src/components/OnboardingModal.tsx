import { useState } from "preact/hooks";
import {
  b64Decode,
  b64Encode,
  generateMnemonic24,
  normalizeServerPinKey,
  pickSpotCheckIndices,
  PortableMfaRequiredError,
  utf8Encode,
  validateMnemonic24,
  type ServerInfo,
} from "@campfire/sdk/browser";
import { pqcReleaseKeyHandles, registerAllowedOrigin, setServerCaPem } from "../sdk/tauriAdapters";
import { normalizeServerUrl } from "../sdk/storeClient";
import { serializeKeypairPayload, type AccountManager } from "../services/accountManager";
import type { PersistedAccountPayload } from "../types";
import { sanitizeDownloadFilename } from "../utils/filename";
import { useEscapeKey } from "../utils/modal";
import { formatSafetyCode } from "./FingerprintModal";

type AuthMode = "login" | "register" | "claim" | "recover";

interface Props {
  manager: AccountManager;
  canClose: boolean;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function OnboardingModal({ manager, canClose, onClose, onSuccess }: Props) {
  const [step, setStep] = useState<"server" | "auth" | "backup">("server");
  const [serverInput, setServerInput] = useState("");
  const [caPem, setCaPem] = useState("");
  const [showCaPem, setShowCaPem] = useState(false);
  const [normalizedUrl, setNormalizedUrl] = useState("");
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [tofuStatus, setTofuStatus] = useState<"new" | "matched" | "mismatch">("new");
  const [pinnedFp, setPinnedFp] = useState<string | null>(null);
  const [tofuConfirmed, setTofuConfirmed] = useState(false);
  const [repinStep, setRepinStep] = useState<0 | 1>(0);
  const [repinBusy, setRepinBusy] = useState(false);

  const [mode, setMode] = useState<AuthMode>("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [serverPassword, setServerPassword] = useState("");
  const [claimToken, setClaimToken] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("Campfire Pager");

  const [mfaNeeded, setMfaNeeded] = useState(false);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaIsBackup, setMfaIsBackup] = useState(false);

  const [mnemonic, setMnemonic] = useState("");
  const [recoverMnemonic, setRecoverMnemonic] = useState("");
  const [recoverSalt, setRecoverSalt] = useState("");
  const [spotIndices, setSpotIndices] = useState<number[]>([]);
  const [spotInputs, setSpotInputs] = useState<Record<number, string>>({});
  const [copiedBackup, setCopiedBackup] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEscapeKey(onClose, canClose);

  const handleDiscover = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const norm = normalizeServerUrl(serverInput);
      await registerAllowedOrigin(norm);
      await setServerCaPem(norm, caPem.trim() || null);
      const tmp = manager.createTemporaryClient(norm);
      const info = await tmp.getInfo(false);
      const pinKey = normalizeServerPinKey(norm);
      const existing = await manager.tofuStore.get(pinKey);
      const actualFp = info.server_sig_fingerprint_sha384.trim().toLowerCase();
      setNormalizedUrl(norm);
      setServerInfo(info);
      setPinnedFp(existing ?? null);
      setRepinStep(0);
      if (existing !== undefined) {
        if (existing.toLowerCase() === actualFp) {
          setTofuStatus("matched");
          setTofuConfirmed(true);
        } else {
          setTofuStatus("mismatch");
          setTofuConfirmed(false);
          setError(
            "Security warning: This server's saved security key changed. Connection is blocked until you verify with the server admin or replace the saved key.",
          );
        }
      } else {
        setTofuStatus("new");
        setTofuConfirmed(false);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRepin = async () => {
    if (!serverInfo || tofuStatus !== "mismatch" || repinStep !== 1) return;
    setRepinBusy(true);
    setError(null);
    try {
      const actualFp = serverInfo.server_sig_fingerprint_sha384.trim().toLowerCase();
      await manager.tofuStore.repinKey(normalizeServerPinKey(normalizedUrl), actualFp);
      setPinnedFp(actualFp);
      setTofuStatus("matched");
      setTofuConfirmed(true);
      setRepinStep(0);
    } catch (err) {
      setError(String(err));
    } finally {
      setRepinBusy(false);
    }
  };

  const proceedToAuth = async () => {
    if (!serverInfo || !tofuConfirmed || tofuStatus === "mismatch" || repinBusy) return;
    setError(null);
    try {
      await manager.tofuStore.verifyServerInfo(serverInfo, normalizedUrl);
      setStep("auth");
    } catch (err) {
      setError(String(err));
    }
  };

  const startBackupFlow = async () => {
    if (password.length < 10) {
      setError("Password must be at least 10 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    if (mode === "register") {
      if (!username.trim()) {
        setError("Username is required.");
        return;
      }
      if (serverInfo?.require_invite && !inviteCode.trim()) {
        setError("This server requires an invite code.");
        return;
      }
    } else if (mode === "claim" && !claimToken.trim()) {
      setError("Admin claim token is required.");
      return;
    }
    setError(null);
    const words = await generateMnemonic24();
    setMnemonic(words);
    setSpotIndices(pickSpotCheckIndices(3));
    setSpotInputs({});
    setCopiedBackup(false);
    setStep("backup");
  };

  const handleLogin = async (e: Event) => {
    e.preventDefault();
    setError(null);
    if (mode === "register" || mode === "claim") {
      await startBackupFlow();
      return;
    }
    if (!serverInfo) return;
    if (mode === "recover") {
      const normUser = username.trim().toLowerCase();
      if (!normUser) {
        setError("Username is required.");
        return;
      }
      if (password.length < 10 || password !== confirmPassword) {
        setError("Enter and confirm a new password (at least 10 characters).");
        return;
      }
      const words = recoverMnemonic.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
      if (!(await validateMnemonic24(words))) {
        setError("Recovery phrase checksum did not match. Double-check all 24 words.");
        return;
      }
      setBusy(true);
      const transientHandles: string[] = [];
      try {
        const client = manager.createTemporaryClient(normalizedUrl);
        let saltB64 = recoverSalt.trim();
        let recKdf: Record<string, unknown> = {};
        if (!saltB64) {
          const rp = await client.recoveryParams(normUser);
          saltB64 = String(rp.recovery_salt ?? "").trim();
          recKdf = rp.kdf_params_json ?? {};
        }
        if (!saltB64) {
          setError("Server did not return recovery salt; enter the salt from your backup kit.");
          return;
        }
        const saltBytes = b64Decode(saltB64);
        const kdf = {
          memoryKib: Number(recKdf.memory_kib ?? 65536),
          timeCost: Number(recKdf.time_cost ?? 3),
          parallelism: Number(recKdf.parallelism ?? 1),
        };
        const recKeys = await client.crypto.deriveRecoveryKeys(utf8Encode(words), saltBytes, kdf);
        const newPwKeys = await client.crypto.derivePasswordKeys(utf8Encode(password), saltBytes, kdf);
        if (recKeys.recoveryVaultKey) transientHandles.push(b64Encode(recKeys.recoveryVaultKey));
        if (newPwKeys.vaultKey) transientHandles.push(b64Encode(newPwKeys.vaultKey));
        try {
          await client.recoveryChallenge({
            username: normUser,
            recovery_auth_secret_b64: b64Encode(recKeys.recoveryAuthSecret),
            totp_code: mfaNeeded ? mfaCode.trim() : null,
          });
          setError("Recovery challenge verified; finish signing in with your new password or Desktop kit.");
        } finally {
          recKeys.master.fill(0);
          recKeys.recoveryAuthSecret.fill(0);
          recKeys.recoveryVaultKey.fill(0);
          newPwKeys.master.fill(0);
          newPwKeys.authSecret.fill(0);
          newPwKeys.vaultKey.fill(0);
        }
      } catch (err) {
        setError(String(err));
      } finally {
        if (transientHandles.length > 0 && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
          await pqcReleaseKeyHandles(transientHandles);
        }
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      const client = manager.createTemporaryClient(normalizedUrl);
      const res = await client.login({
        username: username.trim().toLowerCase(),
        password,
        totpCode: mfaNeeded && !mfaIsBackup ? mfaCode.trim() : null,
        backupCode: mfaNeeded && mfaIsBackup ? mfaCode.trim() : null,
        registerDeviceIfNew: true,
        deviceLabel: deviceLabel.trim() || "Campfire Pager",
      });
      const userObj = (res.user ?? {}) as Record<string, any>;
      const kp = serializeKeypairPayload(client);
      const payload: PersistedAccountPayload = {
        user_id: String(userObj.id ?? client.userId ?? ""),
        username: String(userObj.username ?? username.trim().toLowerCase()),
        display_name: String(userObj.display_name ?? username.trim()),
        server_url: normalizedUrl,
        server_name: serverInfo.community_name || new URL(normalizedUrl).host,
        home_domain: String(userObj.home_domain ?? serverInfo.home_domain ?? new URL(normalizedUrl).host),
        device_id: client.deviceId,
        ...kp,
        ca_pem: caPem.trim() || null,
        max_upload_bytes: Number((serverInfo as any).max_upload_bytes ?? 25 * 1024 * 1024),
        cek_keyring: client.exportKeyring(),
        server_sig_fingerprint: serverInfo.server_sig_fingerprint_sha384,
      };
      await manager.addAndConnectAccount(payload, client, {
        missingHistoricalKeys: Boolean(res.new_device_registered),
      });
      onSuccess(
        res.new_device_registered
          ? `Signed into ${payload.server_name}. Older message history needs an existing device to share epoch keys.`
          : `Connected to ${payload.server_name} as ${payload.username}.`,
      );
      onClose();
    } catch (err) {
      if (err instanceof PortableMfaRequiredError || String(err).toLowerCase().includes("mfa_required")) {
        setMfaNeeded(true);
        setError("Two-factor authentication required. Enter your 6-digit code or a backup code.");
      } else {
        setError(String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleFinalizeBackup = async (e: Event) => {
    e.preventDefault();
    if (!serverInfo) return;
    const words = mnemonic.split(" ");
    for (const idx of spotIndices) {
      if ((spotInputs[idx] ?? "").trim().toLowerCase() !== words[idx]) {
        setError(`Word #${idx + 1} does not match your recovery backup.`);
        return;
      }
    }
    setError(null);
    setBusy(true);
    try {
      const client = manager.createTemporaryClient(normalizedUrl);
      const res =
        mode === "register"
          ? await client.register({
              username: username.trim().toLowerCase(),
              displayName: displayName.trim() || username.trim(),
              password,
              recoveryKey: mnemonic,
              inviteCode: inviteCode.trim() || null,
              serverPassword: serverPassword || null,
              deviceLabel: deviceLabel.trim() || "Campfire Pager",
            })
          : await client.claimAccount({
              claimToken: claimToken.trim(),
              password,
              recoveryKey: mnemonic,
              deviceLabel: deviceLabel.trim() || "Campfire Pager",
            });
      const userObj = (res.user ?? {}) as Record<string, any>;
      const kp = serializeKeypairPayload(client);
      const payload: PersistedAccountPayload = {
        user_id: String(userObj.id ?? client.userId ?? ""),
        username: String(userObj.username ?? username.trim().toLowerCase()),
        display_name: String((userObj.display_name ?? displayName.trim()) || username.trim()),
        server_url: normalizedUrl,
        server_name: serverInfo.community_name || new URL(normalizedUrl).host,
        home_domain: String(userObj.home_domain ?? serverInfo.home_domain ?? new URL(normalizedUrl).host),
        device_id: client.deviceId,
        ...kp,
        ca_pem: caPem.trim() || null,
        max_upload_bytes: Number((serverInfo as any).max_upload_bytes ?? 25 * 1024 * 1024),
        cek_keyring: client.exportKeyring(),
        server_sig_fingerprint: serverInfo.server_sig_fingerprint_sha384,
      };
      await manager.addAndConnectAccount(payload, client);
      onSuccess(`Account ${payload.username} connected to ${payload.server_name}.`);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const downloadBackup = () => {
    const accountLabel = username.trim().toLowerCase() || (mode === "claim" ? "(assigned by claim token)" : "account");
    const content = [
      `Campfire Recovery Backup — ${serverInfo?.community_name ?? normalizedUrl}`,
      `Server: ${normalizedUrl}`,
      `Username: ${accountLabel}`,
      `Created: ${new Date().toISOString()}`,
      "",
      "24-Word BIP-39 Recovery Key (keep offline and private):",
      mnemonic,
      "",
    ].join("\n");
    const blob = new Blob([content], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = sanitizeDownloadFilename(`campfire-recovery-${username.trim().toLowerCase() || "account"}.txt`);
    a.click();
    URL.revokeObjectURL(url);
  };

  const mnemonicWords = mnemonic ? mnemonic.split(" ") : [];

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Add Campfire Server and Account"
      onMouseDown={(e) => {
        if (canClose && e.target === e.currentTarget) onClose();
      }}
    >
      <div class="panel-card modal-card modal-lg">
        <div class="modal-header">
          <div>
            <h2 class="panel-title">Add Campfire Server & Account</h2>
            <p class="muted small">
              {step === "server" && "Step 1 of 2 — Connect to server & verify identity"}
              {step === "auth" && `Step 2 of 2 — ${serverInfo?.community_name ?? normalizedUrl}`}
              {step === "backup" && "Save & verify your 24-word Recovery Key"}
            </p>
          </div>
          {canClose && (
            <button class="icon-btn" type="button" onClick={onClose} aria-label="Close">
              ×
            </button>
          )}
        </div>

        {error && <div class="alert alert-danger">{error}</div>}

        {step === "server" && (
          <form class="stack" onSubmit={handleDiscover}>
            <label class="field">
              <span>Server URL</span>
              <input
                type="text"
                value={serverInput}
                onInput={(e) => setServerInput((e.target as HTMLInputElement).value)}
                placeholder="https://campfire.example.org"
                autoFocus
                required
              />
            </label>
            <button
              type="button"
              class="link-btn"
              onClick={() => setShowCaPem(!showCaPem)}
            >
              {showCaPem ? "Hide LAN / Self-Signed CA PEM" : "LAN / Self-Signed Server? Attach Custom CA PEM"}
            </button>
            {showCaPem && (
              <label class="field">
                <span>Custom CA Certificate (PEM)</span>
                <textarea
                  rows={4}
                  value={caPem}
                  onInput={(e) => setCaPem((e.target as HTMLTextAreaElement).value)}
                  placeholder="-----BEGIN CERTIFICATE-----"
                />
              </label>
            )}
            <div class="row-end">
              <button class="btn btn-primary" type="submit" disabled={busy}>
                {busy ? "Checking server…" : "Discover Server"}
              </button>
            </div>

            {serverInfo && (
              <div class="tofu-card">
                <div class="tofu-title">{serverInfo.community_name}</div>
                <div class="small muted">
                  Version {serverInfo.server_version} · Encryption: Verified
                  {serverInfo.require_invite ? " · Invite Required" : " · Open Registration"}
                </div>
                {tofuStatus !== "mismatch" && (
                  <div class="fingerprint-box">{formatSafetyCode(serverInfo.server_sig_fingerprint_sha384)}</div>
                )}
                {tofuStatus === "mismatch" && (
                  <div class="stack">
                    <div class="alert alert-danger">
                      <strong>Saved security key does not match.</strong> This can happen after a server reinstall, or if someone is trying to intercept your connection. Do not continue unless the server admin confirmed the new Safety Code below.
                    </div>
                    <div class="small muted">Saved Safety Code (Old)</div>
                    <div class="fingerprint-box">{formatSafetyCode(pinnedFp ?? "")}</div>
                    <div class="small muted">Received Safety Code (New)</div>
                    <div class="fingerprint-box">{formatSafetyCode(serverInfo.server_sig_fingerprint_sha384)}</div>
                    {repinStep === 0 ? (
                      <div class="row-start">
                        <button
                          class="btn"
                          type="button"
                          disabled={repinBusy}
                          onClick={() => setRepinStep(1)}
                        >
                          Forget Old Pin & Trust New Key
                        </button>
                      </div>
                    ) : (
                      <div class="alert alert-warning stack">
                        <div class="small">
                          Are you sure? Replacing the saved key stops warning about this change and trusts the new Safety Code for future connections.
                        </div>
                        <div class="row-start">
                          <button
                            class="btn"
                            type="button"
                            disabled={repinBusy}
                            onClick={() => setRepinStep(0)}
                          >
                            Cancel
                          </button>
                          <button
                            class="btn btn-danger"
                            type="button"
                            disabled={repinBusy}
                            onClick={() => void handleConfirmRepin()}
                          >
                            {repinBusy ? "Updating…" : "Confirm: Replace Saved Key"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {tofuStatus === "matched" && (
                  <div class="small muted">Verified against your saved server key.</div>
                )}
                {tofuStatus === "new" && (
                  <label class="checkbox-row">
                    <input
                      type="checkbox"
                      checked={tofuConfirmed}
                      onChange={(e) => setTofuConfirmed((e.target as HTMLInputElement).checked)}
                    />
                    <span>I trust this server's Safety Code.</span>
                  </label>
                )}
                <div class="row-end">
                  <button
                    class="btn btn-primary"
                    type="button"
                    disabled={!tofuConfirmed || tofuStatus === "mismatch" || repinBusy}
                    onClick={() => void proceedToAuth()}
                  >
                    Continue
                  </button>
                </div>
              </div>
            )}
          </form>
        )}

        {step === "auth" && (
          <form class="stack" onSubmit={handleLogin}>
            <div class="segmented">
              <button type="button" class={mode === "login" ? "seg active" : "seg"} onClick={() => { setMode("login"); setMfaNeeded(false); setError(null); }}>
                Sign In
              </button>
              <button type="button" class={mode === "register" ? "seg active" : "seg"} onClick={() => { setMode("register"); setMfaNeeded(false); setError(null); }}>
                Register New Account
              </button>
              <button type="button" class={mode === "claim" ? "seg active" : "seg"} onClick={() => { setMode("claim"); setMfaNeeded(false); setError(null); }}>
                Claim Account
              </button>
              <button type="button" class={mode === "recover" ? "seg active" : "seg"} onClick={() => { setMode("recover"); setMfaNeeded(false); setError(null); }}>
                Recover
              </button>
            </div>

            {mode === "claim" ? (
              <label class="field">
                <span>One-Time Admin Claim Token</span>
                <input
                  type="text"
                  value={claimToken}
                  onInput={(e) => setClaimToken((e.target as HTMLInputElement).value)}
                  required
                />
              </label>
            ) : (
              <label class="field">
                <span>Username</span>
                <input
                  type="text"
                  value={username}
                  onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
                  placeholder="alice"
                  required
                />
              </label>
            )}

            {mode === "register" && (
              <>
                <label class="field">
                  <span>Display Name</span>
                  <input
                    type="text"
                    value={displayName}
                    onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)}
                    placeholder="Alice"
                  />
                </label>
                <label class="field">
                  <span>
                    Invite Code {serverInfo?.require_invite ? "(Required)" : "(Optional)"}
                  </span>
                  <input
                    type="text"
                    value={inviteCode}
                    onInput={(e) => setInviteCode((e.target as HTMLInputElement).value)}
                    required={Boolean(serverInfo?.require_invite)}
                    placeholder="CAMP-XXXX-XXXX"
                  />
                </label>
                <label class="field">
                  <span>Server Password (if required by server)</span>
                  <input
                    type="password"
                    value={serverPassword}
                    onInput={(e) => setServerPassword((e.target as HTMLInputElement).value)}
                  />
                </label>
              </>
            )}

            <label class="field">
              <span>Password</span>
              <input
                type="password"
                value={password}
                onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                required
              />
            </label>

            {(mode === "register" || mode === "claim") && (
              <label class="field">
                <span>Confirm Password</span>
                <input
                  type="password"
                  value={confirmPassword}
                  onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                  required
                />
              </label>
            )}

            <label class="field">
              <span>Device Label</span>
              <input
                type="text"
                value={deviceLabel}
                onInput={(e) => setDeviceLabel((e.target as HTMLInputElement).value)}
                placeholder="Campfire Pager"
              />
            </label>

            {mode === "recover" && (
              <>
                <label class="field">
                  <span>24-Word Recovery Phrase</span>
                  <textarea
                    rows={3}
                    value={recoverMnemonic}
                    onInput={(e) => setRecoverMnemonic((e.target as HTMLTextAreaElement).value)}
                    placeholder="word1 word2 … word24"
                    required
                  />
                </label>
                <label class="field">
                  <span>Recovery Salt (optional — auto-fetched via /recovery/params)</span>
                  <input
                    type="text"
                    value={recoverSalt}
                    onInput={(e) => setRecoverSalt((e.target as HTMLInputElement).value)}
                    placeholder="Only needed for legacy servers"
                  />
                </label>
                <label class="field">
                  <span>Confirm New Password</span>
                  <input
                    type="password"
                    value={confirmPassword}
                    onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                    required
                  />
                </label>
              </>
            )}

            {mode === "login" && mfaNeeded && (
              <div class="tofu-card">
                <label class="field">
                  <span>{mfaIsBackup ? "Single-Use Backup Code" : "6-Digit Authenticator Code (TOTP)"}</span>
                  <input
                    type="text"
                    value={mfaCode}
                    onInput={(e) => setMfaCode((e.target as HTMLInputElement).value)}
                    placeholder={mfaIsBackup ? "XXXX-XXXX" : "123456"}
                    autoFocus
                    required
                  />
                </label>
                <button
                  type="button"
                  class="link-btn"
                  onClick={() => {
                    setMfaIsBackup(!mfaIsBackup);
                    setMfaCode("");
                  }}
                >
                  {mfaIsBackup ? "Use authenticator code instead" : "Use a single-use backup code"}
                </button>
              </div>
            )}

            <div class="row-between">
              <button class="btn" type="button" onClick={() => setStep("server")}>
                Back
              </button>
              <button class="btn btn-primary" type="submit" disabled={busy}>
                {busy
                  ? "Working…"
                  : mode === "login"
                    ? "Sign In"
                    : mode === "recover"
                      ? "Verify Recovery Key"
                      : "Generate Recovery Key"}
              </button>
            </div>
          </form>
        )}

        {step === "backup" && (
          <form class="stack" onSubmit={handleFinalizeBackup}>
            <div class="alert alert-warning">
              Write these 24 words down offline. Campfire is zero-knowledge — losing both your password and recovery key means losing access to encrypted history.
            </div>
            <div class="mnemonic-grid">
              {mnemonicWords.map((w, i) => (
                <div class="mnemonic-word" key={i}>
                  <span class="muted">{i + 1}.</span> {w}
                </div>
              ))}
            </div>
            <div class="row-start">
              <button
                class="btn"
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(mnemonic);
                  setCopiedBackup(true);
                }}
              >
                {copiedBackup ? "Copied" : "Copy 24 Words"}
              </button>
              <button class="btn" type="button" onClick={downloadBackup}>
                Save Printable Backup (.txt)
              </button>
            </div>
            <div class="tofu-card">
              <div class="tofu-title">Spot-Check Verification</div>
              <p class="small muted">Confirm these 3 words from your backup before creating your account:</p>
              <div class="spot-grid">
                {spotIndices.map((idx) => (
                  <label class="field" key={idx}>
                    <span>Word #{idx + 1}</span>
                    <input
                      type="text"
                      value={spotInputs[idx] ?? ""}
                      onInput={(e) =>
                        setSpotInputs({
                          ...spotInputs,
                          [idx]: (e.target as HTMLInputElement).value,
                        })
                      }
                      required
                    />
                  </label>
                ))}
              </div>
            </div>
            <div class="row-between">
              <button class="btn" type="button" onClick={() => setStep("auth")}>
                Back
              </button>
              <button class="btn btn-primary" type="submit" disabled={busy}>
                {busy ? "Registering PQ identity…" : "Create & Connect Account"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
